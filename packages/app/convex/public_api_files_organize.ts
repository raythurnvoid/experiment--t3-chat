// The public API doors that organize files: `/api/v1/files/stat`, `/api/v1/files/mkdir`,
// `/api/v1/files/move`, `/api/v1/files/copy`, `/api/v1/files/delete`, `/api/v1/files/restore`,
// `/api/v1/files/trash/list`, `/api/v1/files/trash/areas`, and `/api/v1/files/jobs/get` (routes in
// `public_api_files_organize_http_routes.ts`).
//
// They act as the API key, with the same Locked, not hidden rules as `files/list`: a path the key
// cannot open answers "Permission denied", never "not found". The Trash doors, `restore` and `jobs/get`
// also serve plugins, which act as their file pair.

import { v, ConvexError, type Infer } from "convex/values";
import type { RegisteredMutation, RegisteredQuery } from "convex/server";
import { validate } from "convex-helpers/validators";
import { z } from "zod";

import { internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { internalMutation } from "./functions.ts";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel";
import {
	access_control_create_file_checker,
	access_control_db_authorize_membership,
	access_control_db_can_act_on_file_node,
	access_control_db_filter_readable_file_nodes,
	access_control_subject_validator,
} from "./access_control.ts";
import { activities_is_active } from "./activities_db.ts";
import {
	files_archive_runs_db_delete_target,
	files_archive_runs_db_find_saved_restore_left_node,
	files_archive_runs_db_parent_refusal,
	files_archive_runs_PLUGIN_RESTORE_MESSAGES,
} from "./files_archive_runs.ts";
import { files_archive_runs_parent_in_trash_message } from "../server/files-archive-runs.ts";
import { files_nodes_db_archive_named_nodes, files_nodes_db_restore_named_nodes } from "./files_nodes.ts";
import { files_nodes_db_get_file_revision } from "./files_nodes_content.ts";
import { files_nodes_db_create_node_recursively_at_path } from "./files_nodes_create_db.ts";
import { files_transfer_db_start_for_api } from "./files_transfer.ts";
import { files_transfer_status_db_require_activity } from "./files_transfer_status.ts";
import { files_write_policy_db_has_write_context_permission } from "./files_write_policy_db.ts";
import {
	public_api_db_revalidate_file_write_principal,
	public_api_db_revalidate_live_plugin_run,
	public_api_get_invalid_name_message,
} from "./public_api.ts";
import { plugins_db_get_live_service_account } from "./plugins_service_accounts.ts";
import { public_api_validate_canonical_folder_path } from "./public_api_plugin_files.ts";
import {
	public_api_authorize_request,
	public_api_settle_plugin_call_best_effort,
	public_api_visibility_user_id,
} from "./public_api_http_auth.ts";
import { public_api_credentials_db_get_write_context } from "./public_api_credentials_db.ts";
import type { r2_get_assets_ready_states_Result } from "./r2.ts";
import { rate_limiter_limit_by_key } from "./rate_limiter.ts";
import app_convex_schema, { files_refused_error_code_validator } from "./schema.ts";
import { convex_error } from "../server/convex-utils.ts";
import { crypto_open_cursor, crypto_seal_cursor, crypto_sha256_hex } from "../server/crypto-utils.ts";
import {
	files_db_create_path_lookups,
	files_db_create_unshared_checker,
	files_db_get_path_access,
	files_unshared_refusal_reason,
} from "../server/files.ts";
import {
	files_saved_placement_db_get_node,
	files_saved_placement_db_get_node_place,
} from "../server/files-saved-placement.ts";
import { files_trash_entries_db_range } from "../server/files-trash-entries.ts";
import type { files_nodes_WriteContext } from "../server/files-write-policy.ts";
import { plugins_file_grants_db_validate_pair } from "../server/plugins-file-grants.ts";
import { public_api_get_content_version } from "../server/public-api-content-version.ts";
import { server_path_normalize, server_request_json_parse_and_validate } from "../server/server-utils.ts";
import {
	files_archive_operation_id_time,
	files_check_request_path_length,
	files_node_has_editable_text_content,
	files_ROOT_ID,
	files_TRANSFER_SELECTION_PAGE_SIZE,
} from "../shared/files.ts";
import { path_extract_segments_from } from "../shared/paths.ts";
import type { public_api_Scope } from "../shared/public-api.ts";
import { should_never_happen } from "../shared/shared-utils.ts";

const STAT_MAX_PATHS = 100;

/**
 * Answer each path as found, missing, or denied, like `stat` on a file system.
 */
export const get_paths = internalQuery({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		subject: access_control_subject_validator,
		paths: v.array(v.string()),
	},
	returns: v.array(
		v.union(
			v.object({
				path: v.string(),
				status: v.literal("found"),
				node: v.object({
					name: v.string(),
					kind: v.union(v.literal("file"), v.literal("folder")),
					nodeId: v.id("files_nodes"),
					contentType: v.union(v.string(), v.null()),
					updatedAt: v.number(),
					assetId: v.union(v.id("files_r2_assets"), v.null()),
					locked: v.boolean(),
					readOnly: v.union(v.boolean(), v.null()),
					restricted: v.union(v.boolean(), v.null()),
					revision: v.union(v.string(), v.null()),
					editableText: v.union(v.boolean(), v.null()),
				}),
			}),
			v.object({ path: v.string(), status: v.union(v.literal("missing"), v.literal("denied")) }),
		),
	),
	handler: async (ctx, args) => {
		// Each path costs a few index reads that grow with its depth, never with folder size.
		return await Promise.all(
			args.paths.map(async (path) => {
				const access = await files_db_get_path_access(ctx, { ...args, path });
				if (access.status === "missing") return { path, status: "missing" as const };
				// A locked item shows as a locked row only when its folder is readable, like in `files/list`.
				if (!access.node) return { path, status: "denied" as const };
				// A locked item must not tell when its content changes.
				const openFile = access.status === "found" && access.node.kind === "file" ? access.node : null;
				return {
					path,
					status: "found" as const,
					node: {
						name: access.node.name,
						kind: access.node.kind,
						nodeId: access.node._id,
						contentType: access.node.contentType,
						updatedAt: access.node.updatedAt,
						assetId: access.node.assetId,
						locked: access.status === "locked",
						readOnly: access.status === "locked" ? null : access.node.readOnly,
						restricted:
							access.node.kind === "folder" && access.status === "found" ? access.node.isRestrictedScopeRoot : null,
						revision: openFile
							? (await files_nodes_db_get_file_revision(ctx.db, { node: openFile, path })).revision
							: null,
						editableText: openFile && files_node_has_editable_text_content(openFile),
					},
				};
			}),
		);
	},
});

type get_paths_Result =
	typeof get_paths extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

const stat_body_validator = z
	.object({
		paths: z.array(z.string()).min(1),
	})
	.strict();

export type public_api_files_organize_http_stat_Body = z.infer<typeof stat_body_validator>;

export async function public_api_files_organize_http_stat(args: {
	ctx: ActionCtx;
	request: Request;
	path: "/api/v1/files/stat";
}) {
	const { ctx, request, path } = args;

	const auth = await public_api_authorize_request({
		ctx,
		request,
		requiredScope: "files:list" satisfies public_api_Scope,
		allowedKinds: ["user_api_key"],
		route: path,
	});
	if (auth._nay) {
		return auth._nay;
	}
	const principal = auth._yay.principal;

	const body = await server_request_json_parse_and_validate(request, stat_body_validator);
	if (body._nay) {
		return { status: 400, body: { message: body._nay.message, errorCode: "invalid_input" } } as const;
	}
	// Count the paths here, not in the schema, so the answer names the limit.
	if (body._yay.paths.length > STAT_MAX_PATHS) {
		return {
			status: 400,
			body: {
				message: `Check at most ${STAT_MAX_PATHS} paths at once. Split the list into several calls.`,
				errorCode: "invalid_input",
			},
		} as const;
	}

	const paths: string[] = [];
	for (const rawPath of body._yay.paths) {
		if (!rawPath.startsWith("/")) {
			return {
				status: 400,
				body: { message: "Path must be absolute.", errorCode: "invalid_input", path: rawPath },
			} as const;
		}
		const length = files_check_request_path_length(rawPath);
		if (length._nay) {
			return {
				status: 400,
				body: { message: length._nay.message, errorCode: "invalid_input", path: rawPath },
			} as const;
		}
		const normalized = server_path_normalize(rawPath);
		if (normalized === "/") {
			return {
				status: 400,
				body: { message: "Path must not be the workspace root.", errorCode: "invalid_input", path: rawPath },
			} as const;
		}
		paths.push(normalized);
	}

	const results = (await ctx.runQuery(internal.public_api_files_organize.get_paths, {
		organizationId: principal.organizationId,
		workspaceId: principal.workspaceId,
		subject: principal.subject,
		paths,
	})) as get_paths_Result;

	// Keep readiness separate, the same way `files/list` does.
	const assetIds = results.flatMap((result) =>
		result.status === "found" && result.node.assetId ? [result.node.assetId] : [],
	);
	const assetStates: r2_get_assets_ready_states_Result =
		assetIds.length > 0 ? await ctx.runQuery(internal.r2.get_assets_ready_states, { assetIds }) : {};

	return {
		status: 200,
		body: {
			items: await Promise.all(
				results.map(async (result) => {
					if (result.status !== "found") {
						return { path: result.path, status: result.status };
					}
					const { node } = result;
					const assetState = node.assetId ? assetStates[node.assetId] : undefined;
					const status =
						node.kind === "file" && !node.locked
							? assetState && !assetState.ready
								? ("pending" as const)
								: ("ready" as const)
							: null;
					return {
						path: result.path,
						status: result.status,
						// The same item shape as `files/list`, without `parentNodeId`: a path can name an item
						// that is shared inside a locked folder, and the id of that folder stays private.
						// `revision` and `editableText` are only here, for a caller that writes next. The revision costs
						// more reads for each file.
						item: {
							path: result.path,
							name: node.name,
							kind: node.kind,
							nodeId: node.nodeId,
							contentType: node.contentType,
							updatedAt: node.updatedAt,
							status,
							size: assetState ? assetState.size : null,
							contentVersion:
								status === "ready" && node.assetId
									? await public_api_get_content_version({ nodeId: node.nodeId, assetId: node.assetId })
									: null,
							revision: node.revision,
							editableText: node.editableText,
							locked: node.locked,
							readOnly: node.readOnly,
							restricted: node.restricted,
						},
					};
				}),
			),
		},
		headers: { "Cache-Control": "no-store" },
	} as const;
}

const unshared_refusal_reason_validator = z.enum(["not_personal", "public_link", "restricted_folder", "shared_folder"]);

/**
 * The status and code of a refusal of `files_db_create_unshared_checker`.
 */
function get_unshared_failure(name: "not_ready" | "move_busy" | z.infer<typeof unshared_refusal_reason_validator>) {
	return name === "not_ready" || name === "move_busy"
		? { status: 409 as const, errorCode: name }
		: { status: 409 as const, errorCode: "shared" as const, reason: name };
}

const MKDIR_MAX_PATHS = 20;

// One object per status, so the HTTP action can tie each code to its status.
const mkdir_failure_validator = z.discriminatedUnion("status", [
	z.object({ path: z.string(), status: z.literal(400), errorCode: z.enum(["invalid_input", "too_many_folders"]) }),
	z.object({ path: z.string(), status: z.literal(401), errorCode: z.literal("unauthenticated") }),
	z.object({ path: z.string(), status: z.literal(403), errorCode: z.literal("permission_denied") }),
	z.object({
		path: z.string(),
		status: z.literal(409),
		errorCode: z.enum([
			"file_exists",
			"read_only",
			"move_busy",
			"path_busy",
			"stale_write",
			"not_ready",
			"shared",
			"conflict",
		]),
		reason: unshared_refusal_reason_validator.optional(),
	}),
]);

/**
 * Create folders like `mkdir -p`, all or nothing. Each path is checked as the key in this
 * transaction. A refusal throws, so the folders made for earlier paths roll back too.
 */
export const create_folders = internalMutation({
	args: {
		force: v.optional(v.boolean()),
		credentialId: v.id("api_credentials"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		/** Absolute, canonical folder paths. */
		paths: v.array(v.string()),
		/** The ID of the folder that every path goes directly into. */
		expectedParentNodeId: v.optional(v.string()),
		unsharedOnly: v.optional(v.boolean()),
	},
	returns: v.array(v.object({ path: v.string(), nodeId: v.id("files_nodes"), created: v.boolean() })),
	handler: async (ctx, args) => {
		const now = Date.now();
		const fail = (failArgs: z.infer<typeof mkdir_failure_validator> & { message: string }) => {
			const { message, ...data } = failArgs;
			return convex_error({ message, data });
		};

		// The key and its scopes are the same for every path. Each path's write check is the create below,
		// so the principal check skips it.
		const revalidated = await public_api_db_revalidate_file_write_principal(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.userId,
			principalRef: { kind: "user_api_key", credentialId: args.credentialId },
			force: args.force === true,
			path: args.paths[0],
			eachPathChecked: true,
			now,
		});
		if (revalidated._nay) {
			const { message } = revalidated._nay;
			if (message === "Unauthenticated") {
				throw fail({ path: args.paths[0], message, status: 401, errorCode: "unauthenticated" });
			}
			throw fail({ path: args.paths[0], message, status: 403, errorCode: "permission_denied" });
		}
		const { writeContext } = revalidated._yay;

		const created: Array<{ path: string; nodeId: Id<"files_nodes">; created: boolean }> = [];
		const lookups = await files_db_create_path_lookups(ctx, args);
		const checkUnshared = files_db_create_unshared_checker(ctx, args);
		// Folders already found or made by this request, so nested paths walk each folder once.
		const folders = new Map<string, Doc<"files_nodes">>();
		for (const path of args.paths) {
			const access = await files_db_get_path_access(ctx, {
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				subject: writeContext.subject,
				path,
			});
			// A path inside a locked folder answers the same, whether the name exists there or not.
			if (access.status === "locked" && !access.node) {
				throw fail({ path, message: "Permission denied", status: 403, errorCode: "permission_denied" });
			}
			// Check an existing folder too: somebody can make the old path again after a rename.
			const expectedParent = await lookups.check_expected_parent(path, args.expectedParentNodeId);
			if (expectedParent._nay) {
				throw fail({ path, message: expectedParent._nay.message, status: 409, errorCode: "stale_write" });
			}
			const unshared = await checkUnshared(
				access.status === "missing" ? (await lookups.find_existing_parent(path)).node : access.node,
				"save",
			);
			if (unshared._nay) {
				throw fail({ path, message: unshared._nay.message, ...get_unshared_failure(unshared._nay.name) });
			}
			// An existing folder is fine, like `mkdir -p`. A locked one in a readable folder already shows
			// there as a locked row, so it is fine too.
			if (access.status !== "missing") {
				if (access.node!.kind === "file") {
					throw fail({
						path,
						message: "A file already exists at this path. Pick another path.",
						status: 409,
						errorCode: "file_exists",
					});
				}
				created.push({ path, nodeId: access.node!._id, created: false });
				continue;
			}

			// Path access answers missing when a file sits in the middle of the path.
			const { node: nearest, depth } = await lookups.find_existing_parent(path);
			if (nearest?.kind === "file") {
				throw fail({
					path,
					message: "A file is in the way on this path. Rename or move it, or pick another path.",
					status: 409,
					errorCode: "conflict",
				});
			}

			// Create below the deepest folder that exists, like `files/write`. The folders above it may be
			// locked: a guest writes only inside the folder shared with them. The helper checks write where
			// the folders land, write rules, and name and path limits.
			const nodeId = await files_nodes_db_create_node_recursively_at_path(ctx, {
				userId: args.userId,
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				parentId: nearest?._id ?? files_ROOT_ID,
				path: path_extract_segments_from(path).slice(depth).join("/"),
				kind: "folder",
				writeContext,
				folders,
				now,
			});
			if (nodeId._nay) {
				const { name, message } = nodeId._nay;
				if (message === "Permission denied") {
					throw fail({ path, message, status: 403, errorCode: "permission_denied" });
				}
				// A Read-only target answers 409, like `files/write`.
				if (name === "read_only" || name === "move_busy" || name === "path_busy") {
					throw fail({ path, message, status: 409, errorCode: name });
				}
				if (name === "too_many_folders") {
					throw fail({ path, message, status: 400, errorCode: "too_many_folders" });
				}
				if (name === "name_too_long" || name === "path_too_long") {
					throw fail({ path, message, status: 400, errorCode: "invalid_input" });
				}
				throw fail({ path, message, status: 409, errorCode: "conflict" });
			}
			created.push({ path, nodeId: nodeId._yay, created: true });
		}

		return created;
	},
});

type create_folders_Result =
	typeof create_folders extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

const mkdir_body_validator = z
	.object({
		force: z.boolean().optional(),
		paths: z.array(z.string()).min(1),
		/**
		 * The ID of the folder that every path goes directly into. The request is refused when that
		 * folder is no longer at the path.
		 */
		expectedParentNodeId: z.string().optional(),
		/**
		 * Make the folders only while no other person can open the workspace.
		 */
		unsharedOnly: z.boolean().optional(),
	})
	.strict();

export type public_api_files_organize_http_mkdir_Body = z.infer<typeof mkdir_body_validator>;

export async function public_api_files_organize_http_mkdir(args: {
	ctx: ActionCtx;
	request: Request;
	path: "/api/v1/files/mkdir";
}) {
	const { ctx, request, path } = args;

	const auth = await public_api_authorize_request({
		ctx,
		request,
		requiredScope: "files:write" satisfies public_api_Scope,
		allowedKinds: ["user_api_key"],
		route: path,
	});
	if (auth._nay) {
		return auth._nay;
	}
	const principal = auth._yay.principal;

	const body = await server_request_json_parse_and_validate(request, mkdir_body_validator);
	if (body._nay) {
		return { status: 400, body: { message: body._nay.message, errorCode: "invalid_input" } } as const;
	}
	// Count the paths here, not in the schema, so the answer names the limit.
	if (body._yay.paths.length > MKDIR_MAX_PATHS) {
		return {
			status: 400,
			body: {
				message: `Make at most ${MKDIR_MAX_PATHS} folders at once. Split the list into several calls.`,
				errorCode: "invalid_input",
			},
		} as const;
	}

	const paths: string[] = [];
	for (const rawPath of body._yay.paths) {
		const validated = public_api_validate_canonical_folder_path(rawPath);
		if (validated._nay) {
			return {
				status: 400,
				body: { message: validated._nay.message, errorCode: "invalid_input", path: rawPath },
			} as const;
		}
		if (paths.includes(validated._yay)) {
			return {
				status: 400,
				body: { message: "Duplicate path in batch", errorCode: "invalid_input", path: rawPath },
			} as const;
		}
		paths.push(validated._yay);
	}

	// One token per path, before any write, like `files/write-many`. Creating folders is free in the
	// app, so there is no credit gate.
	const rateLimit = await rate_limiter_limit_by_key(ctx, {
		name: "public_api_files_write_bulk",
		key: `${principal.kind}:${principal.principalKey}`,
		count: paths.length,
	});
	if (rateLimit) {
		return {
			status: 429,
			body: { message: rateLimit.message, errorCode: "rate_limited", retryAfterMs: rateLimit.retryAfterMs },
		} as const;
	}

	let items: create_folders_Result;
	try {
		items = (await ctx.runMutation(internal.public_api_files_organize.create_folders, {
			credentialId: principal.credentialId,
			force: body._yay.force === true,
			organizationId: principal.organizationId,
			workspaceId: principal.workspaceId,
			userId: principal.userId,
			paths,
			expectedParentNodeId: body._yay.expectedParentNodeId,
			unsharedOnly: body._yay.unsharedOnly,
		})) as create_folders_Result;
	} catch (error) {
		const failure =
			error instanceof ConvexError
				? z.object({ message: z.string(), data: mkdir_failure_validator }).safeParse(error.data)
				: null;
		if (!failure?.success) throw error;
		const { message, data } = failure.data;
		// Branch per status and read the code inside the branch. Then the route types tie each code to
		// its own status.
		if (data.status === 400) {
			return { status: 400, body: { message, errorCode: data.errorCode, path: data.path } } as const;
		}
		if (data.status === 401) {
			return { status: 401, body: { message, errorCode: data.errorCode, path: data.path } } as const;
		}
		if (data.status === 403) {
			return { status: 403, body: { message, errorCode: data.errorCode, path: data.path } } as const;
		}
		return {
			status: 409,
			body: {
				message,
				errorCode: data.errorCode,
				path: data.path,
				...(data.reason ? { reason: data.reason } : {}),
			},
		} as const;
	}
	return { status: 200, body: { items }, headers: { "Cache-Control": "no-store" } } as const;
}

/**
 * The code of one refusal of a delete or restore job. Read it when the item is refused and save it with
 * the item, so a retry and `jobs/get` answer the same code.
 *
 * The fixed messages carry no refusal name, so they are read by their text. Other refusals have messages
 * that name items, so they are read by name. A refusal without a known name gets "conflict".
 */
function get_refusal_error_code(refusal: { name?: string | null; message: string }) {
	if (files_unshared_refusal_reason(refusal.name ?? undefined)) return "shared" as const;
	if (refusal.message === "Permission denied") return "permission_denied" as const;
	// A plugin gets "Not in the Trash" for a missing item too, so both mean the Trash item is not there.
	if (refusal.message === "Not found" || refusal.message === files_archive_runs_PLUGIN_RESTORE_MESSAGES.not_in_trash) {
		return "not_found" as const;
	}
	if (refusal.name === "parent_in_trash") return "parent_in_trash" as const;
	if (refusal.name === "not_empty") return "not_empty" as const;
	if (refusal.name === "read_only") return "read_only" as const;
	if (refusal.name === "move_busy") return "move_busy" as const;
	// `busy`: another job holds these items, or a purge has started the item.
	if (refusal.name === "busy") return "path_busy" as const;
	return "conflict" as const;
}

const DELETE_MAX_PATHS = 200;

// One object per status, so the HTTP action can tie each code to its status.
const delete_failure_validator = z.discriminatedUnion("status", [
	z.object({ status: z.literal(401), errorCode: z.literal("unauthenticated") }),
	z.object({ status: z.literal(403), errorCode: z.literal("permission_denied") }),
	z.object({
		status: z.literal(409),
		errorCode: z.enum(["request_id_reused", "not_ready", "move_busy", "shared", "update_required", "conflict"]),
		reason: unshared_refusal_reason_validator.optional(),
	}),
	z.object({ status: z.literal(429), errorCode: z.literal("rate_limited"), retryAfterMs: z.number() }),
]);

/**
 * Archive the named paths with the app's archive job, like `rm` with several files. A path that is
 * missing or locked is refused alone, and the other paths are still archived.
 *
 * A retry with the same `requestId` and paths answers like the first call and archives nothing again.
 * A request that started no job saves nothing, so its retry runs again.
 */
export const delete_paths = internalMutation({
	args: {
		force: v.optional(v.boolean()),
		credentialId: v.id("api_credentials"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		requestId: v.string(),
		/** Absolute, normalized paths, not the root. */
		paths: v.array(v.string()),
		targets: v.optional(
			v.array(
				v.object({
					nodeId: v.string(),
					expectedRevision: v.optional(v.string()),
					revisionPath: v.optional(v.string()),
					emptyOnly: v.optional(v.literal(true)),
				}),
			),
		),
		unsharedOnly: v.optional(v.boolean()),
	},
	returns: v.object({
		jobId: v.union(v.id("activities"), v.null()),
		isDone: v.boolean(),
		refused: v.array(
			v.object({ path: v.string(), message: v.string(), errorCode: files_refused_error_code_validator }),
		),
	}),
	handler: async (ctx, args) => {
		const fail = (failArgs: z.infer<typeof delete_failure_validator> & { message: string }) => {
			const { message, ...data } = failArgs;
			return convex_error({ message, data });
		};

		const revalidated = await public_api_db_revalidate_file_write_principal(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.userId,
			principalRef: { kind: "user_api_key", credentialId: args.credentialId },
			force: args.force === true,
			path: args.paths[0],
			eachPathChecked: true,
			now: Date.now(),
		});
		if (revalidated._nay) {
			const { message } = revalidated._nay;
			if (message === "Unauthenticated") {
				throw fail({ message, status: 401, errorCode: "unauthenticated" });
			}
			throw fail({ message, status: 403, errorCode: "permission_denied" });
		}
		const { subject } = revalidated._yay.writeContext;

		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_active_user_organization_workspace", (q) =>
				q
					.eq("active", true)
					.eq("userId", args.userId)
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId),
			)
			.first();
		if (!membership) {
			throw fail({ message: "Unauthenticated", status: 401, errorCode: "unauthenticated" });
		}

		// Look for an earlier run first: after a finished delete, the paths are "Not found". The key's id
		// in the request id keeps it apart from the request ids of other keys.
		const requestId = `api:${args.credentialId}:${args.requestId}`;
		// The "delete" tag keeps this hash apart from a restore's hash, which uses the same request ids.
		// Keep the old hash for a completed replay. A new request also binds each target to its path.
		const inputHash = await crypto_sha256_hex(
			JSON.stringify([
				"delete",
				args.paths,
				...(args.force === true ? [true] : []),
				...(args.unsharedOnly === true ? ["unsharedOnly"] : []),
				...(args.targets
					? [
							args.targets.map((target) => [
								target.nodeId,
								target.expectedRevision ?? null,
								...(target.revisionPath === undefined ? [] : [target.revisionPath]),
								...(target.emptyOnly ? [true] : []),
							]),
						]
					: []),
			]),
		);
		const previous = await ctx.db
			.query("files_archive_runs")
			.withIndex("by_user_workspace_apiRequest", (q) =>
				q.eq("userId", args.userId).eq("workspaceId", args.workspaceId).eq("apiRequest.requestId", requestId),
			)
			.unique();
		if (previous?.apiRequest) {
			if (previous.apiRequest.inputHash !== inputHash) {
				throw fail({
					message: "This requestId was already used for another request. Send a new requestId.",
					status: 409,
					errorCode: "request_id_reused",
				});
			}
			const jobId = previous.apiRequest.activityIds[0]!;
			const activity = await ctx.db.get("activities", jobId);
			return {
				jobId,
				// History cleanup deletes a job 7 days after it ends.
				isDone: !activity || !activities_is_active(activity.status),
				// A delete saves only path refusals. The other shape is a restore's node refusal.
				refused: previous.apiRequest.refused.flatMap((item) => ("nodeId" in item ? [] : [item])),
			};
		}

		const updateRequired = () =>
			fail({
				message:
					"Update the sync client. Protected deletes need each original nodeId and each file's expectedRevision.",
				status: 409,
				errorCode: "update_required",
			});
		if (args.unsharedOnly && args.targets?.length !== args.paths.length) throw updateRequired();
		if (args.targets && !args.unsharedOnly) {
			throw fail({ message: "Delete targets require unsharedOnly.", status: 409, errorCode: "conflict" });
		}

		// The same bucket as Archive in the app, so a key cannot archive faster than its person.
		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: args.userId });
		if (rateLimit) {
			throw fail({
				message: rateLimit.message,
				status: 429,
				errorCode: "rate_limited",
				retryAfterMs: rateLimit.retryAfterMs,
			});
		}

		const checkUnshared = files_db_create_unshared_checker(ctx, args);
		const unsharedWorkspace = await checkUnshared(null);
		if (unsharedWorkspace._nay) {
			throw fail({ message: unsharedWorkspace._nay.message, ...get_unshared_failure(unsharedWorkspace._nay.name) });
		}

		// Resolve each path as the key. Locked answers "Permission denied", never "Not found".
		const refused: Array<{
			path: string;
			message: string;
			errorCode: Infer<typeof files_refused_error_code_validator>;
		}> = [];
		const pathByNodeId = new Map<Id<"files_nodes">, string>();
		const deleteTargets: Record<Id<"files_nodes">, string> = {};
		for (const [index, path] of args.paths.entries()) {
			const access = await files_db_get_path_access(ctx, { ...args, subject, path });
			if (access.status !== "found") {
				refused.push(
					access.status === "locked"
						? { path, message: "Permission denied", errorCode: "permission_denied" }
						: { path, message: "Not found", errorCode: "not_found" },
				);
				continue;
			}
			const unshared = await checkUnshared(access.node);
			if (unshared._nay) {
				refused.push({ path, message: unshared._nay.message, errorCode: "shared" });
				continue;
			}
			const target = args.targets?.[index];
			if (target) {
				const node = access.node;
				if (node.kind === "file" && !target.expectedRevision) throw updateRequired();
				const current = await files_archive_runs_db_delete_target(ctx, node);
				// Compare the original revision on this same node. Never open the earlier path.
				// The job keeps the revision at the current path so a later move also stops it.
				const original =
					node.kind === "file" && target.revisionPath !== undefined
						? (await files_nodes_db_get_file_revision(ctx.db, { node, path: target.revisionPath })).revision
						: current;
				if (
					!current ||
					node._id !== target.nodeId ||
					node.path !== path ||
					(node.kind === "file"
						? target.emptyOnly || original !== target.expectedRevision
						: target.expectedRevision !== undefined || target.revisionPath !== undefined) ||
					(node.kind === "folder" && args.paths.some((other) => other.startsWith(path + "/")))
				) {
					throw fail({ message: "Delete targets changed or overlap.", status: 409, errorCode: "conflict" });
				}
				deleteTargets[node._id] = current;
			}
			pathByNodeId.set(access.node._id, path);
		}
		if (pathByNodeId.size === 0 || (args.unsharedOnly && refused.length > 0)) {
			return { jobId: null, isDone: true, refused };
		}

		const archived = await files_nodes_db_archive_named_nodes(ctx, {
			userAuth: { id: args.userId },
			membership,
			nodeIds: [...pathByNodeId.keys()],
			credentialId: args.credentialId,
			force: args.force === true,
			unsharedOnly: args.unsharedOnly,
			deleteTargets: args.unsharedOnly ? deleteTargets : undefined,
		});
		const refusedData = archived._nay?.data && "refusedItems" in archived._nay.data ? archived._nay.data : null;
		// Refused before any file write. Its one message is for every found path.
		if (archived._nay && !refusedData) {
			for (const path of pathByNodeId.values())
				refused.push({ path, message: archived._nay.message, errorCode: get_refusal_error_code(archived._nay) });
			return { jobId: null, isDone: true, refused };
		}
		// Every item was refused before a job started, and `data` has each one's own reason. A path not in
		// the list is inside a refused folder, or it was already archived and is skipped like `rm -f`.
		if (refusedData) {
			const refusedPaths: string[] = [];
			for (const item of refusedData.refusedItems) {
				const path = pathByNodeId.get(item.nodeId)!;
				refusedPaths.push(path);
				refused.push({ path, message: item.refusal.message, errorCode: get_refusal_error_code(item.refusal) });
			}
			for (const path of pathByNodeId.values()) {
				if (!refusedPaths.includes(path) && refusedPaths.some((folderPath) => path.startsWith(`${folderPath}/`)))
					refused.push({
						path,
						message: "Not deleted, because a folder above it was not deleted.",
						errorCode: "conflict",
					});
			}
			return { jobId: null, isDone: true, refused };
		}
		if (!archived._yay) {
			return { jobId: null, isDone: true, refused };
		}

		const job = archived._yay;
		const refusalByNodeId = new Map(job.refusedItems.map((item) => [item.nodeId, item]));
		for (const nodeId of job.notArchivedNodeIds) {
			const refusal = refusalByNodeId.get(nodeId);
			const path = pathByNodeId.get(nodeId)!;
			// A named path inside a refused folder stays with that folder.
			refused.push(
				refusal
					? { path, message: refusal.message, errorCode: get_refusal_error_code(refusal) }
					: { path, message: "Not deleted, because a folder above it was not deleted.", errorCode: "conflict" },
			);
		}
		// A delete from a key always keeps its job, so the job can hold the request for a retry.
		await ctx.db.patch("files_archive_runs", job.runId, {
			apiRequest: { requestId, inputHash, refused, activityIds: [job.activityId] },
		});
		return { jobId: job.activityId, isDone: job.isDone, refused };
	},
});

type delete_paths_Result =
	typeof delete_paths extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

const delete_body_validator = z
	.object({
		force: z.boolean().optional(),
		// Old servers only accept strings. They cannot silently drop a condition on an object.
		paths: z.union([
			z.array(z.string()).min(1),
			z
				.array(
					z
						.object({
							path: z.string(),
							nodeId: z.string().min(1),
							expectedRevision: z.string().optional(),
							revisionPath: z.string().startsWith("/").optional(),
							emptyOnly: z.literal(true).optional(),
						})
						.strict(),
				)
				.min(1),
		]),
		/**
		 * Delete only while no other person can open the workspace. The job checks it again at its steps.
		 */
		unsharedOnly: z.boolean().optional(),
		/**
		 * Send the same `requestId` and body again to retry safely. The answer then names the same job.
		 */
		requestId: z.string().min(1).max(64),
	})
	.strict();

export type public_api_files_organize_http_delete_Body = z.infer<typeof delete_body_validator>;

export async function public_api_files_organize_http_delete(args: {
	ctx: ActionCtx;
	request: Request;
	path: "/api/v1/files/delete";
}) {
	const { ctx, request, path } = args;

	const auth = await public_api_authorize_request({
		ctx,
		request,
		requiredScope: "files:write" satisfies public_api_Scope,
		allowedKinds: ["user_api_key"],
		route: path,
	});
	if (auth._nay) {
		return auth._nay;
	}
	const principal = auth._yay.principal;

	// Handle a missing ID here to name it in the error; the public body type still requires it.
	const body = await server_request_json_parse_and_validate(
		request,
		delete_body_validator.partial({ requestId: true }),
	);
	if (body._nay) {
		return { status: 400, body: { message: body._nay.message, errorCode: "invalid_input" } } as const;
	}
	if (body._yay.requestId === undefined) {
		return {
			status: 400,
			body: {
				message: "requestId is required. Send a unique ID and reuse it when retrying the same delete.",
				errorCode: "invalid_input",
			},
		} as const;
	}
	// Count the paths here, not in the schema, so the answer names the limit.
	if (body._yay.paths.length > DELETE_MAX_PATHS) {
		return {
			status: 400,
			body: {
				message: `Delete at most ${DELETE_MAX_PATHS} paths at once. Split the list into several calls.`,
				errorCode: "invalid_input",
			},
		} as const;
	}

	const paths: string[] = [];
	const targets: Array<{ nodeId: string; expectedRevision?: string; revisionPath?: string; emptyOnly?: true }> = [];
	for (const entry of body._yay.paths) {
		const rawPath = typeof entry === "string" ? entry : entry.path;
		if (typeof entry !== "string")
			targets.push({
				nodeId: entry.nodeId,
				expectedRevision: entry.expectedRevision,
				revisionPath: entry.revisionPath,
				emptyOnly: entry.emptyOnly,
			});
		if (!rawPath.startsWith("/")) {
			return {
				status: 400,
				body: { message: "Path must be absolute.", errorCode: "invalid_input", path: rawPath },
			} as const;
		}
		const normalized = server_path_normalize(rawPath);
		if (normalized === "/") {
			return {
				status: 400,
				body: { message: "Path must not be the workspace root.", errorCode: "invalid_input", path: rawPath },
			} as const;
		}
		if (paths.includes(normalized)) {
			return {
				status: 400,
				body: { message: "Duplicate path in batch", errorCode: "invalid_input", path: rawPath },
			} as const;
		}
		paths.push(normalized);
	}

	// One token per call. The archive job also charges the person's tree-write bucket.
	const rateLimit = await rate_limiter_limit_by_key(ctx, {
		name: "public_api_files_write_bulk",
		key: `${principal.kind}:${principal.principalKey}`,
	});
	if (rateLimit) {
		return {
			status: 429,
			body: { message: rateLimit.message, errorCode: "rate_limited", retryAfterMs: rateLimit.retryAfterMs },
		} as const;
	}

	let result: delete_paths_Result;
	try {
		result = (await ctx.runMutation(internal.public_api_files_organize.delete_paths, {
			credentialId: principal.credentialId,
			force: body._yay.force === true,
			organizationId: principal.organizationId,
			workspaceId: principal.workspaceId,
			userId: principal.userId,
			requestId: body._yay.requestId,
			paths,
			targets: targets.length ? targets : undefined,
			unsharedOnly: body._yay.unsharedOnly,
		})) as delete_paths_Result;
	} catch (error) {
		const failure =
			error instanceof ConvexError
				? z.object({ message: z.string(), data: delete_failure_validator }).safeParse(error.data)
				: null;
		if (!failure?.success) throw error;
		const { message, data } = failure.data;
		if (data.status === 401) {
			return { status: 401, body: { message, errorCode: data.errorCode } } as const;
		}
		if (data.status === 403) {
			return { status: 403, body: { message, errorCode: data.errorCode } } as const;
		}
		if (data.status === 409) {
			return {
				status: 409,
				body: { message, errorCode: data.errorCode, ...(data.reason ? { reason: data.reason } : {}) },
			} as const;
		}
		return {
			status: 429,
			body: { message, errorCode: data.errorCode, retryAfterMs: data.retryAfterMs },
		} as const;
	}
	return {
		status: 200,
		body: result,
		headers: { "Cache-Control": "no-store" },
	} as const;
}

const TRASH_LIST_MAX_ITEMS = 100;

const TRASH_AREA_REMOVED = "areaNodeId was removed. Use folderNodeId.";

/**
 * Check the live pair and the no-guest Trash rule once per request.
 * Return the refusal message, or null when the request may continue.
 */
export const get_plugin_trash_access = internalQuery({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		pairId: v.id("plugins_file_pairs"),
	},
	returns: v.union(v.string(), v.null()),
	handler: async (ctx, args) => {
		const pair = await plugins_file_grants_db_validate_pair(ctx, { pairId: args.pairId, userId: args.userId });
		if (!pair || pair.organizationId !== args.organizationId || pair.workspaceId !== args.workspaceId)
			return "Permission denied";
		// Guests have no Trash. This checks the route once, not each selected file.
		const membership = (await ctx.db.get("organizations_workspaces_users", pair.membershipId))!;
		const allowed = await access_control_db_authorize_membership(ctx, {
			userAuth: { id: args.userId },
			membership,
			permission: "content.read",
		});
		return allowed._nay ? "Permission denied" : null;
	},
});

export const list_trash_page = internalQuery({
	args: {
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		subject: access_control_subject_validator,
		all: v.boolean(),
		folderNodeId: v.union(v.string(), v.null()),
		entriesCursor: v.union(v.string(), v.null()),
		numItems: v.number(),
	},
	returns: v.union(
		v.object({
			status: v.union(
				v.literal("denied"),
				v.literal("folder_in_trash"),
				v.literal("folder_not_found"),
				v.literal("not_a_folder"),
			),
		}),
		v.object({
			status: v.literal("page"),
			rows: v.array(
				v.object({
					nodeId: v.id("files_nodes"),
					path: v.union(v.string(), v.null()),
					name: v.string(),
					kind: v.union(v.literal("file"), v.literal("folder")),
					contentType: v.union(v.string(), v.null()),
					updatedAt: v.number(),
					updatedBy: v.union(v.string(), v.null()),
					assetId: v.union(v.id("files_r2_assets"), v.null()),
					archiveOperationId: v.string(),
					locked: v.boolean(),
				}),
			),
			entriesCursor: v.union(v.string(), v.null()),
			isDone: v.boolean(),
		}),
	),
	handler: async (ctx, args) => {
		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_active_user_organization_workspace", (q) =>
				q
					.eq("active", true)
					.eq("userId", args.userId)
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId),
			)
			.first();
		if (!membership) return { status: "denied" as const };
		// A guest has no Trash view, like in the app (`files_tree.list_trash_entries`). A key bound to a
		// service account acts as the account, so its person does not count. An account with one folder
		// grant still lists the Trash of that folder.
		if (args.subject.kind === "user") {
			const workspaceRead = await access_control_db_authorize_membership(ctx, {
				userAuth: { id: args.userId },
				membership,
				permission: "content.read",
			});
			if (workspaceRead._nay) return { status: "denied" as const };
		}
		// Check the owner or live folder on every page.
		let parentId: Id<"files_nodes"> | "root" | "all" = files_ROOT_ID;
		if (args.all) {
			if (
				args.subject.kind !== "user" ||
				args.subject.plugin ||
				(await ctx.db.get("organizations", args.organizationId))?.ownerUserId !== args.subject.userId
			)
				return { status: "denied" as const };
			parentId = "all";
		} else if (args.folderNodeId !== null) {
			const folderId = ctx.db.normalizeId("files_nodes", args.folderNodeId);
			const folderNode = folderId ? await files_saved_placement_db_get_node(ctx.db, folderId) : null;
			if (
				!folderNode ||
				folderNode.organizationId !== args.organizationId ||
				folderNode.workspaceId !== args.workspaceId
			) {
				return { status: "folder_not_found" as const };
			}
			if (
				!(await access_control_db_can_act_on_file_node(ctx, {
					...args,
					fileNode: folderNode,
					permission: "content.read",
				}))
			) {
				return { status: "denied" as const };
			}
			if (folderNode.kind !== "folder") return { status: "not_a_folder" as const };
			if (folderNode.archiveOperationId !== null) return { status: "folder_in_trash" as const };
			parentId = folderNode._id;
		} else if (
			!(await access_control_db_can_act_on_file_node(ctx, { ...args, fileNode: null, permission: "content.read" }))
		) {
			return { status: "denied" as const };
		}

		const result = await files_trash_entries_db_range(ctx, args, parentId).paginate({
			cursor: args.entriesCursor,
			numItems: args.numItems,
		});
		// During a Move the saved view can lead cleanup. Skip only entries already out of Trash.
		const nodes = (
			await Promise.all(result.page.map((entry) => files_saved_placement_db_get_node(ctx.db, entry.nodeId)))
		).filter((node): node is Doc<"files_nodes"> => node !== null && node.archiveOperationId !== null);
		const readable = new Set(
			(
				await access_control_db_filter_readable_file_nodes(ctx, {
					organizationId: args.organizationId,
					workspaceId: args.workspaceId,
					subject: args.subject,
					nodes,
				})
			).map((node) => node._id),
		);
		const rows = nodes.map((node) => {
			const locked = !readable.has(node._id);
			return {
				nodeId: node._id,
				path: locked ? null : args.all ? (node.archivedPath ?? node.path) : node.path,
				name: node.name,
				kind: node.kind,
				contentType: node.contentType,
				updatedAt: node.updatedAt,
				// Locked, not hidden: a locked row shows name, type, size and dates only.
				updatedBy: locked ? null : node.updatedBy,
				assetId: node.assetId,
				archiveOperationId: node.archiveOperationId!,
				locked,
			};
		});
		return { status: "page" as const, rows, entriesCursor: result.continueCursor, isDone: result.isDone };
	},
});

type list_trash_page_Result =
	typeof list_trash_page extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

const trash_list_body_validator = z
	.object({
		areaNodeId: z.unknown().optional(),
		all: z.boolean().optional(),
		folderNodeId: z.string().min(1).max(64).optional(),
		// A real cursor is about 1.4 KB. The cap stops a huge string before the server decodes it.
		cursor: z.string().max(16384).nullable().optional(),
		limit: z.number().int().min(1).max(TRASH_LIST_MAX_ITEMS).optional(),
	})
	.strict();

export type public_api_files_organize_http_trash_list_Body = Omit<
	z.infer<typeof trash_list_body_validator>,
	"areaNodeId"
>;

export async function public_api_files_organize_http_trash_list(args: {
	ctx: ActionCtx;
	request: Request;
	path: "/api/v1/files/trash/list";
}) {
	const { ctx, request, path } = args;

	const auth = await public_api_authorize_request({
		ctx,
		request,
		requiredScope: "files:list" satisfies public_api_Scope,
		allowedKinds: ["user_api_key", "plugin_run", "plugin_ui"],
		route: path,
	});
	if (auth._nay) {
		return auth._nay;
	}
	const { principal, pluginCallId } = auth._yay;
	const userId = public_api_visibility_user_id(principal);

	// A run fails if a claimed call stays open. Close it before every refusal.
	const fail = async <ErrorCode extends string>(failArgs: {
		status: number;
		message: string;
		errorCode: ErrorCode;
	}) => {
		await public_api_settle_plugin_call_best_effort(ctx, {
			callId: pluginCallId,
			status: "failed",
			responseStatus: failArgs.status,
			errorCode: failArgs.errorCode,
			errorMessage: failArgs.message,
		});
		return { message: failArgs.message, errorCode: failArgs.errorCode };
	};

	if (principal.kind !== "user_api_key") {
		if (principal.subject.kind !== "plugin_pair") {
			return {
				status: 403,
				body: await fail({
					status: 403,
					message: "Permission denied",
					errorCode: "permission_denied",
				}),
			} as const;
		}
		const denied: string | null = await ctx.runQuery(internal.public_api_files_organize.get_plugin_trash_access, {
			organizationId: principal.organizationId,
			workspaceId: principal.workspaceId,
			userId,
			pairId: principal.subject.pairId,
		});
		if (denied !== null) {
			return {
				status: 403,
				body: await fail({ status: 403, message: denied, errorCode: "permission_denied" }),
			} as const;
		}
	}
	const body = await server_request_json_parse_and_validate(request, trash_list_body_validator);
	if (body._nay) {
		return {
			status: 400,
			body: await fail({ status: 400, message: body._nay.message, errorCode: "invalid_input" }),
		} as const;
	}
	if (body._yay.areaNodeId !== undefined) {
		return {
			status: 400,
			body: await fail({ status: 400, message: TRASH_AREA_REMOVED, errorCode: "invalid_input" }),
		} as const;
	}
	const all = body._yay.all === true;
	if (all && (principal.kind !== "user_api_key" || principal.subject.kind !== "user")) {
		return {
			status: 403,
			body: await fail({ status: 403, message: "Permission denied", errorCode: "permission_denied" }),
		} as const;
	}
	if (all && body._yay.folderNodeId !== undefined) {
		return {
			status: 400,
			body: await fail({ status: 400, message: "Send either all or folderNodeId.", errorCode: "invalid_input" }),
		} as const;
	}
	const numItems = body._yay.limit ?? TRASH_LIST_MAX_ITEMS;
	const folderNodeId = body._yay.folderNodeId ?? null;

	const viewArgs = {
		organizationId: principal.organizationId,
		workspaceId: principal.workspaceId,
		visibilityUserId: userId,
		subject: principal.subject,
		folderPath: "/",
	};
	const memberArgs = {
		organizationId: principal.organizationId,
		workspaceId: principal.workspaceId,
		userId,
	};
	const [view, membership] = await Promise.all([
		ctx.runQuery(internal.files_visible.internal_get_move_view, viewArgs),
		ctx.runQuery(internal.public_api.get_file_read_membership, memberArgs),
	]);
	if (!view || !membership) {
		return {
			status: 403,
			body: await fail({ status: 403, message: "Permission denied", errorCode: "permission_denied" }),
		} as const;
	}
	const scope = JSON.stringify([
		principal.principalKey,
		principal.subject,
		membership,
		all ? "all" : "folder",
		folderNodeId,
		view.generation,
		view.cohortId,
		view.view,
	]);
	// Clients restart with `cursor: null` on this code, like on `files/list`.
	const invalid_cursor = async () =>
		({
			status: 400,
			body: await fail({
				status: 400,
				message: "This Trash cursor changed. Start a new page.",
				errorCode: "invalid_cursor",
			}),
		}) as const;
	let entriesCursor: string | null = null;
	if (body._yay.cursor != null) {
		let opened: unknown;
		try {
			opened = await crypto_open_cursor({ purpose: "files_trash_list", scope, cursor: body._yay.cursor });
		} catch (error) {
			if (!(error instanceof ConvexError)) throw error;
			return await invalid_cursor();
		}
		if (!validate(v.object({ entriesCursor: v.string() }), opened)) return await invalid_cursor();
		entriesCursor = opened.entriesCursor;
	}

	let result: list_trash_page_Result;
	try {
		result = await ctx.runQuery(internal.public_api_files_organize.list_trash_page, {
			...memberArgs,
			subject: principal.subject,
			all,
			folderNodeId,
			entriesCursor,
			numItems,
		});
	} catch (error) {
		if (
			!(error instanceof ConvexError) ||
			!z.object({ paginationError: z.literal("InvalidCursor") }).safeParse(error.data).success
		)
			throw error;
		return await invalid_cursor();
	}
	if (result.status === "folder_not_found")
		return {
			status: 404,
			body: await fail({ status: 404, message: "Folder not found", errorCode: "not_found" }),
		} as const;
	if (result.status === "not_a_folder")
		return {
			status: 400,
			body: await fail({ status: 400, message: "folderNodeId must name a folder.", errorCode: "invalid_input" }),
		} as const;
	if (result.status === "folder_in_trash")
		return {
			status: 409,
			body: await fail({
				status: 409,
				message: "This folder is in Trash. Restore it first.",
				errorCode: "folder_in_trash",
			}),
		} as const;
	if (result.status !== "page")
		return {
			status: 403,
			body: await fail({ status: 403, message: "Permission denied", errorCode: "permission_denied" }),
		} as const;
	const { rows: page, isDone } = result;

	// A Move that started or ended during the page changes the sources, so the page could miss rows.
	const [currentView, currentMembership] = await Promise.all([
		ctx.runQuery(internal.files_visible.internal_get_move_view, viewArgs),
		ctx.runQuery(internal.public_api.get_file_read_membership, memberArgs),
	]);
	if (
		!currentView ||
		currentView.generation !== view.generation ||
		currentView.cohortId !== view.cohortId ||
		currentView.view !== view.view ||
		currentView.migrationDirection !== view.migrationDirection ||
		JSON.stringify(currentMembership) !== JSON.stringify(membership)
	) {
		return await invalid_cursor();
	}

	const assetIds = page.flatMap((row) => (row.kind === "file" && row.assetId ? [row.assetId] : []));
	const assetStates: r2_get_assets_ready_states_Result =
		assetIds.length > 0 ? await ctx.runQuery(internal.r2.get_assets_ready_states, { assetIds }) : {};

	await public_api_settle_plugin_call_best_effort(ctx, {
		callId: pluginCallId,
		status: "succeeded",
		responseStatus: 200,
	});
	return {
		status: 200,
		body: {
			items: page.map((row) => {
				const assetState = row.assetId ? assetStates[row.assetId] : undefined;
				return {
					path: row.path,
					name: row.name,
					kind: row.kind,
					nodeId: row.nodeId,
					contentType: row.contentType,
					updatedAt: row.updatedAt,
					size: assetState ? assetState.size : null,
					locked: row.locked,
					archiveOperationId: row.archiveOperationId,
					// The time inside the archive operation id.
					operationAt: files_archive_operation_id_time(row.archiveOperationId),
					// The last person who changed the item, the app's "Changed by". Usually this is who deleted it.
					// After a restore with Skip, it is who restored it, because Skip puts the item in a new delete.
					changedBy: row.updatedBy,
					top: true,
				};
			}),
			cursor: isDone
				? null
				: await crypto_seal_cursor({
						purpose: "files_trash_list",
						scope,
						payload: { entriesCursor: result.entriesCursor },
					}),
			isDone,
		},
		headers: { "Cache-Control": "no-store" },
	} as const;
}

export async function public_api_files_organize_http_trash_areas(args: {
	ctx: ActionCtx;
	request: Request;
	path: "/api/v1/files/trash/areas";
}) {
	const { ctx, request, path } = args;

	const auth = await public_api_authorize_request({
		ctx,
		request,
		requiredScope: "files:list" satisfies public_api_Scope,
		allowedKinds: ["user_api_key", "plugin_run", "plugin_ui"],
		route: path,
	});
	if (auth._nay) {
		return auth._nay;
	}
	await public_api_settle_plugin_call_best_effort(ctx, {
		callId: auth._yay.pluginCallId,
		status: "failed",
		responseStatus: 410,
		errorCode: "gone",
		errorMessage: TRASH_AREA_REMOVED,
	});
	return { status: 410, body: { message: TRASH_AREA_REMOVED, errorCode: "gone" } } as const;
}

/**
 * Each path or node can come from its own delete, and each delete starts its own job in this one
 * mutation. A member's key used about 16 database queries per path, so 200 paths came close to the
 * 4,096 query limit. 100 leaves room for restricted folders, which cost more access reads.
 */
const RESTORE_MAX_ITEMS = 100;

// One object per status, so the HTTP action can tie each code to its status.
const restore_failure_validator = z.discriminatedUnion("status", [
	z.object({ status: z.literal(401), errorCode: z.literal("unauthenticated") }),
	z.object({ status: z.literal(403), errorCode: z.literal("permission_denied") }),
	z.object({ status: z.literal(409), errorCode: z.literal("request_id_reused") }),
	z.object({ status: z.literal(429), errorCode: z.literal("rate_limited"), retryAfterMs: z.number() }),
]);

const restore_principal_validator = v.union(
	v.object({ kind: v.literal("user_api_key"), credentialId: v.id("api_credentials") }),
	/**
	 * A plugin's backend run. The HTTP action passes the hash of the token it was given, never the
	 * token, and the call that the request claimed. The mutation checks both again.
	 */
	v.object({
		kind: v.literal("plugin_run"),
		runId: v.id("plugins_event_runs"),
		callId: v.id("plugins_event_run_calls"),
		tokenHash: v.string(),
	}),
);

/**
 * The refusals a request saved, for a retry or a job reader. A plugin may see a path only
 * when it sent it and can read the item now. A path selector that kept the item's id is checked
 * again with `checker`. A path selector without an id gets a null path, because looking up an old
 * refusal by its path could find another item. A node selector has no path.
 */
async function db_render_restore_refusals(
	ctx: QueryCtx | MutationCtx,
	args: {
		organizationId: Id<"organizations">;
		workspaceId: Id<"organizations_workspaces">;
		refused: NonNullable<Doc<"files_archive_runs">["apiRequest"]>["refused"];
		pluginRetry?: boolean;
		checker: ReturnType<typeof access_control_create_file_checker>;
	},
) {
	return await Promise.all(
		args.refused.map(async ({ parentId, ...refusal }) => {
			if (parentId) {
				const reason = await files_archive_runs_db_parent_refusal(ctx, args.checker, parentId);
				refusal.message = reason.message;
				if (!reason.folderId) return { ...refusal, path: null };
			}
			if (!args.pluginRetry) return refusal;
			if (!("nodeId" in refusal)) return { path: null, message: refusal.message, errorCode: refusal.errorCode };
			if (refusal.path === null) return refusal;
			const nodeId = ctx.db.normalizeId("files_nodes", refusal.nodeId);
			const node = nodeId ? await files_saved_placement_db_get_node(ctx.db, nodeId) : null;
			const isReadable =
				node !== null &&
				node.organizationId === args.organizationId &&
				node.workspaceId === args.workspaceId &&
				(await args.checker.can(node, "content.read"));
			return { ...refusal, path: isReadable ? refusal.path : null };
		}),
	);
}

/**
 * Restore the named items from the Trash with the app's restore job. Each path names the archived item
 * at that path. Each node names one archived item by id, with the `archiveOperationId` the caller saw
 * in `files/trash/list`. The job brings back only each selected item and its descendants with the
 * same delete id, one job per delete. An item that is missing, locked, or not archived is refused
 * alone, and the other items are still restored.
 *
 * A plugin run acts as its file pair, with fixed refusal messages. Its replies and its saved request
 * name only paths the plugin sent (see `db_render_restore_refusals`).
 */
export const restore_items = internalMutation({
	args: {
		force: v.optional(v.boolean()),
		principal: restore_principal_validator,
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		/** Absolute, normalized paths, not the root. Empty when `nodes` names the items. */
		paths: v.array(v.string()),
		/** Empty when `paths` names the items. Not normalized: the ids come from the request body. */
		nodes: v.array(v.object({ nodeId: v.string(), archiveOperationId: v.string() })),
		onConflict: v.union(v.literal("keep_both"), v.literal("skip")),
		/** Null for a dry run (`preview_restore`), which saves no request to retry. */
		requestId: v.union(v.string(), v.null()),
	},
	returns: v.object({
		jobIds: v.array(v.id("activities")),
		isDone: v.boolean(),
		refused: v.array(
			v.union(
				// A plugin's retry gets a null path where it may not see the path now.
				v.object({
					path: v.union(v.string(), v.null()),
					message: v.string(),
					errorCode: files_refused_error_code_validator,
				}),
				v.object({
					nodeId: v.string(),
					path: v.union(v.string(), v.null()),
					message: v.string(),
					errorCode: files_refused_error_code_validator,
				}),
			),
		),
	}),
	handler: async (ctx, args) => {
		const fail = (failArgs: z.infer<typeof restore_failure_validator> & { message: string }) => {
			const { message, ...data } = failArgs;
			return convex_error({ message, data });
		};
		const now = Date.now();
		const credentialId = args.principal.kind === "user_api_key" ? args.principal.credentialId : null;

		let writeContext: files_nodes_WriteContext;
		// A plugin run: the pins its jobs keep, and its own copy of the force check, which only a new
		// job needs. Null for a key.
		let pluginRestore: {
			pins: NonNullable<Doc<"files_archive_runs">["plugin"]>;
			canForce: boolean;
		} | null = null;
		if (args.principal.kind === "plugin_run") {
			const { principal } = args;
			// Check the token, the run and the claimed call here, in the transaction that accepts the work.
			// The HTTP action checked them before, but the run can end or the token can change since.
			const pluginRun = await ctx.db.get("plugins_event_runs", principal.runId);
			if (!pluginRun || pluginRun.apiTokenHash !== principal.tokenHash) {
				throw fail({ message: "Unauthenticated", status: 401, errorCode: "unauthenticated" });
			}
			const live = await public_api_db_revalidate_live_plugin_run(ctx, {
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				runId: pluginRun._id,
				now,
				requiredScope: "files:restore",
			});
			if (live._nay) {
				const { message } = live._nay;
				if (message === "Unauthenticated") {
					throw fail({ message, status: 401, errorCode: "unauthenticated" });
				}
				throw fail({ message, status: 403, errorCode: "permission_denied" });
			}
			const { installation, subject } = live._yay;
			const call = await ctx.db.get("plugins_event_run_calls", principal.callId);
			if (
				!call ||
				call.status !== "started" ||
				call.kind !== "api_request" ||
				call.route !== "/api/v1/files/restore" ||
				call.runId !== pluginRun._id ||
				call.organizationId !== pluginRun.organizationId ||
				call.workspaceId !== pluginRun.workspaceId ||
				call.installationId !== installation._id ||
				call.pluginVersionId !== pluginRun.pluginVersionId ||
				pluginRun.actorUserId !== args.userId
			) {
				throw fail({ message: "Unauthenticated", status: 401, errorCode: "unauthenticated" });
			}
			// An upload run's authority ends with the file that started it. Check the source before new work.
			// A job that was accepted never checks it again, so losing the source later does not stop it.
			if (pluginRun.fileNodeId) {
				const source = await files_saved_placement_db_get_node(ctx.db, pluginRun.fileNodeId);
				if (
					!source ||
					source.archiveOperationId !== null ||
					source.organizationId !== args.organizationId ||
					source.workspaceId !== args.workspaceId
				) {
					throw fail({ message: "Unauthenticated", status: 401, errorCode: "unauthenticated" });
				}
			}
			// The live check above validated the run's pair by its exact ids and membership lifetime. Both
			// the run and the installation must still accept Restore.
			if (
				!pluginRun.acceptedCapabilities.includes("workspace.files.restore") ||
				!installation.acceptedCapabilities.includes("workspace.files.restore")
			) {
				throw fail({ message: "Permission denied", status: 403, errorCode: "permission_denied" });
			}
			writeContext = {
				subject,
				actorUserId: args.userId,
				resourceScope: { kind: "workspace" },
				force: args.force === true,
			};
			pluginRestore = {
				pins: {
					installationId: installation._id,
					filePairId: subject.pairId,
					pluginVersionId: installation.pluginVersionId,
					serviceAccountId: pluginRun.serviceAccountId,
					capabilitiesAcceptedAt: installation.capabilitiesAcceptedAt,
				},
				canForce:
					pluginRun.acceptedCapabilities.includes("workspace.files.manage-read-only") &&
					installation.acceptedCapabilities.includes("workspace.files.manage-read-only"),
			};
		} else {
			const revalidated = await public_api_db_revalidate_file_write_principal(ctx, {
				organizationId: args.organizationId,
				workspaceId: args.workspaceId,
				userId: args.userId,
				principalRef: { kind: "user_api_key", credentialId: args.principal.credentialId },
				force: args.force === true,
				// Each item is checked below, so a restore by nodes passes the root like `write-many` does.
				path: args.paths[0] ?? "/",
				eachPathChecked: true,
				now,
			});
			if (revalidated._nay) {
				const { message } = revalidated._nay;
				if (message === "Unauthenticated") {
					throw fail({ message, status: 401, errorCode: "unauthenticated" });
				}
				throw fail({ message, status: 403, errorCode: "permission_denied" });
			}
			// A key bound to a service account acts as the account here and at every step of the job, like
			// `delete`. The person still owns the job, its Activity, and its rate buckets.
			writeContext = revalidated._yay.writeContext;
		}
		const { subject } = writeContext;

		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_active_user_organization_workspace", (q) =>
				q
					.eq("active", true)
					.eq("userId", args.userId)
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId),
			)
			.first();
		if (!membership) {
			throw fail({ message: "Unauthenticated", status: 401, errorCode: "unauthenticated" });
		}
		// Guests have no Trash, like on the plugin Trash doors. Check it once, not for each item.
		if (
			pluginRestore &&
			(
				await access_control_db_authorize_membership(ctx, {
					userAuth: { id: args.userId },
					membership,
					permission: "content.read",
				})
			)._nay
		) {
			throw fail({ message: "Permission denied", status: 403, errorCode: "permission_denied" });
		}

		// Look for an earlier run first: after a finished restore, the items are no longer archived. The
		// key's id in the request id keeps it apart from the request ids of other keys. A plugin's request id
		// holds its installation and file pair, not its run, so a later run of the same plugin for the same
		// person finds it.
		const requestId =
			args.requestId === null
				? null
				: pluginRestore
					? `plugin:${pluginRestore.pins.installationId}:${pluginRestore.pins.filePairId}:${args.requestId}`
					: `api:${credentialId}:${args.requestId}`;
		// Only opting into force changes the request identity. A paths request hashes the bare paths list,
		// and a nodes request adds a "nodes" tag, so the two can never share a hash.
		const inputHash = await crypto_sha256_hex(
			JSON.stringify([
				...(args.nodes.length > 0 ? ["nodes", args.nodes] : [args.paths]),
				args.onConflict,
				...(args.force === true ? [true] : []),
			]),
		);
		// One checker for the whole answer, so up to 100 items share its reads. Nothing here changes grants.
		const checker = access_control_create_file_checker(ctx, { ...args, subject });
		const previous =
			requestId === null
				? null
				: await ctx.db
						.query("files_archive_runs")
						.withIndex("by_user_workspace_apiRequest", (q) =>
							q.eq("userId", args.userId).eq("workspaceId", args.workspaceId).eq("apiRequest.requestId", requestId),
						)
						.unique();
		if (previous?.apiRequest) {
			if (previous.apiRequest.inputHash !== inputHash) {
				throw fail({
					message: "This requestId was already used for another request. Send a new requestId.",
					status: 409,
					errorCode: "request_id_reused",
				});
			}
			// At most one job per path or node, so at most 100 reads.
			const activities = await Promise.all(
				previous.apiRequest.activityIds.map((activityId) => ctx.db.get("activities", activityId)),
			);
			return {
				jobIds: previous.apiRequest.activityIds,
				// History cleanup deletes a job 7 days after it ends.
				isDone: activities.every((activity) => !activity || !activities_is_active(activity.status)),
				// A retry starts no work, so it needs no check of force, targets or landing. A plugin sees again
				// only the paths it may read now.
				refused: await db_render_restore_refusals(ctx, {
					...args,
					refused: previous.apiRequest.refused,
					checker,
					pluginRetry: !!pluginRestore,
				}),
			};
		}
		// A forced plugin restore needs Read-only management on the run and the installation. Only new work
		// checks it, so an old forced request still answers its retry after an upgrade took the capability.
		if (pluginRestore && args.force === true && !pluginRestore.canForce) {
			throw fail({ message: "Permission denied", status: 403, errorCode: "permission_denied" });
		}

		// The same bucket as Restore in the app, so a key cannot restore faster than its person.
		const rateLimit = await rate_limiter_limit_by_key(ctx, { name: "files_tree_write", key: args.userId });
		if (rateLimit) {
			throw fail({
				message: rateLimit.message,
				status: 429,
				errorCode: "rate_limited",
				retryAfterMs: rateLimit.retryAfterMs,
			});
		}

		// Resolve each path or node to its archived item, as the key. Locked answers "Permission denied",
		// never "Not found". Each item costs a few index reads, never a read of a whole folder.
		//
		// A plugin gets the fixed messages of `files_archive_runs_PLUGIN_RESTORE_MESSAGES` and only the
		// paths it sent. A path it sent keeps the id of the one item found there when the plugin can read it,
		// so a retry can check that item again. A node it sent never gets a path.
		type Selector = { path: string } | { nodeId: string; path: string | null };
		const refused: NonNullable<Doc<"files_archive_runs">["apiRequest"]>["refused"] = [];
		const nodes: Doc<"files_nodes">[] = [];
		const selectors = new Map<Id<"files_nodes">, Selector>();
		const add_node = (node: Doc<"files_nodes">, selector: Selector) => {
			nodes.push(node);
			selectors.set(node._id, selector);
		};
		// A plugin gets nothing on an item whose folder is in Trash (`pair_trash_allows` in `access_control.ts`).
		// But when the plugin also sends that folder, the folder's job brings the item back with it. So keep
		// each locked item here, and decide it after every item is checked, so the request order does not
		// change the answer.
		type Refusal = (typeof refused)[number];
		const pluginLocked: { node: Doc<"files_nodes">; selector: Selector; refusal: Refusal }[] = [];
		const refuse_locked = (node: Doc<"files_nodes"> | null, selector: Selector, refusal: Refusal) => {
			refused.push(refusal);
			if (pluginRestore && node) pluginLocked.push({ node, selector, refusal });
		};
		const notFoundMessage = pluginRestore ? files_archive_runs_PLUGIN_RESTORE_MESSAGES.not_in_trash : "Not found";
		for (const path of args.paths) {
			// Two reads are enough to tell one archived item from several.
			const archived = await ctx.db
				.query("files_nodes")
				.withIndex("by_organization_workspace_path_archiveOperation", (q) =>
					q
						.eq("organizationId", args.organizationId)
						.eq("workspaceId", args.workspaceId)
						.eq("moveCohortId", undefined)
						.eq("path", path)
						.gt("archiveOperationId", null),
				)
				.take(2);
			// No archived item here. Answer like the tree does, so a path inside a locked folder stays
			// "Permission denied" whether it exists or not.
			if (archived.length === 0) {
				const access = await files_db_get_path_access(ctx, { ...args, subject, path });
				refused.push({
					path,
					message:
						access.status === "locked"
							? "Permission denied"
							: access.status === "found"
								? "Not in the Trash"
								: notFoundMessage,
					errorCode: access.status === "locked" ? "permission_denied" : "not_found",
				});
				continue;
			}

			// An archived item the key cannot open is locked, like a locked row in its folder.
			let isReadable = true;
			for (const fileNode of archived) {
				isReadable &&= await checker.can(fileNode, "content.read");
			}
			if (!isReadable) {
				refuse_locked(
					archived.length === 1 ? archived[0]! : null,
					{ nodeId: archived[0]!._id, path },
					{ path, message: "Permission denied", errorCode: "permission_denied" },
				);
				continue;
			}
			// The same path was archived more than once, for example after a new item took the name.
			if (archived.length > 1) {
				refused.push({
					path,
					message:
						"Several deleted items have this path. Find the one you want in files/trash/list and restore it by nodes.",
					errorCode: "conflict",
				});
				continue;
			}

			// Per node, like Restore in the app. An archived node keeps the restricted scope it had.
			const node = archived[0]!;
			const selector: Selector = pluginRestore ? { nodeId: node._id, path } : { path };
			if (
				!(await files_write_policy_db_has_write_context_permission(ctx, {
					...args,
					writeContext,
					membership,
					node,
					permission: "content.write",
					// A pair has access per chosen item, so its checks share the answer's checker.
					checker: pluginRestore ? checker : null,
				}))
			) {
				refuse_locked(node, selector, { ...selector, message: "Permission denied", errorCode: "permission_denied" });
				continue;
			}
			add_node(node, selector);
		}
		for (const selector of args.nodes) {
			const nodeId = ctx.db.normalizeId("files_nodes", selector.nodeId);
			// Read the item where the saved view shows it, like `files/trash/list` does. A published Move
			// shows its new place and Trash stamp before its cleanup rewrites the node doc.
			const node = nodeId ? await files_saved_placement_db_get_node(ctx.db, nodeId) : null;
			if (!node || node.organizationId !== args.organizationId || node.workspaceId !== args.workspaceId) {
				refused.push({ nodeId: selector.nodeId, path: null, message: notFoundMessage, errorCode: "not_found" });
				continue;
			}
			// Check access before the item's state, so a locked item does not tell whether it changed.
			if (!(await checker.can(node, "content.read"))) {
				// An item from another delete than the one the caller saw never comes back with a folder.
				refuse_locked(
					node.archiveOperationId === selector.archiveOperationId ? node : null,
					{ nodeId: selector.nodeId, path: null },
					{ nodeId: selector.nodeId, path: null, message: "Permission denied", errorCode: "permission_denied" },
				);
				continue;
			}
			const path = pluginRestore ? null : node.path;
			// The item was restored, or restored and deleted again, since the caller listed it. Never restore
			// another delete than the one the caller saw.
			if (node.archiveOperationId !== selector.archiveOperationId) {
				refused.push({
					nodeId: selector.nodeId,
					path,
					message: "This Trash item changed. List the Trash and pick it again.",
					errorCode: "conflict",
				});
				continue;
			}
			if (
				!(await files_write_policy_db_has_write_context_permission(ctx, {
					...args,
					writeContext,
					membership,
					node,
					permission: "content.write",
					checker: pluginRestore ? checker : null,
				}))
			) {
				refuse_locked(
					node,
					{ nodeId: selector.nodeId, path },
					{ nodeId: selector.nodeId, path, message: "Permission denied", errorCode: "permission_denied" },
				);
				continue;
			}
			add_node(node, { nodeId: selector.nodeId, path });
		}
		// A locked item inside an accepted folder of the same delete and the same restricted scope comes back
		// with that folder. The job checks it against the folder's answer (`top` in `db_check_writable_nodes`),
		// so answer it like that folder. An item in another restricted scope still needs its own choice.
		for (const { node, selector, refusal } of pluginLocked) {
			const isCarried = nodes.some(
				(root) =>
					root.archiveOperationId === node.archiveOperationId &&
					root.restrictedScopeNodeId === node.restrictedScopeNodeId &&
					root.treePath.endsWith("/") &&
					node.treePath.startsWith(root.treePath),
			);
			if (!isCarried) continue;
			refused.splice(refused.indexOf(refusal), 1);
			add_node(node, selector);
		}
		const restored = await files_nodes_db_restore_named_nodes(ctx, {
			userAuth: { id: args.userId },
			membership,
			nodes,
			credentialId,
			plugin: pluginRestore?.pins,
			force: args.force === true,
			// Nobody can answer a question for an API job, so the choice is made up front.
			applyToRemaining: { file: args.onConflict, folder: args.onConflict },
			stopAtRefusal: false,
		});
		for (const { nodeId, parentId } of restored.parentRefusals) {
			refused.push({
				...selectors.get(nodeId)!,
				parentId,
				message: files_archive_runs_parent_in_trash_message(),
				errorCode: "parent_in_trash",
			});
			selectors.delete(nodeId);
		}
		for (const refusal of restored.refusals) {
			for (const node of nodes) {
				const selector = selectors.get(node._id);
				if (!selector || node.archiveOperationId !== refusal.archiveOperationId) continue;
				refused.push({ ...selector, message: refusal.nay.message, errorCode: get_refusal_error_code(refusal.nay) });
			}
		}

		// The jobs include a job that stopped partway, because it keeps what it restored.
		const jobIds = restored.jobs.map((job) => job.activityId);
		// An API restore always keeps its jobs, so one of them can hold the request for a retry. Use the
		// last one: the jobs run one after another, so it ends last, and history cleanup deletes it last.
		const lastJob = restored.jobs.at(-1);
		if (lastJob && requestId !== null) {
			await ctx.db.patch("files_archive_runs", lastJob.runId, {
				apiRequest: { requestId, inputHash, refused, activityIds: jobIds },
			});
		}
		return {
			jobIds,
			isDone: restored.jobs.every((job) => job.isDone),
			refused: await db_render_restore_refusals(ctx, { ...args, refused, checker }),
		};
	},
});

type restore_items_Result =
	typeof restore_items extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * `files/restore` with `dryRun`: run the real restore, read each job like `files/jobs/get` does, then
 * throw so Convex undoes every write of this mutation. Files, jobs, Activity and scheduled steps are
 * never saved. The preview uses the same code as the restore, so the two cannot drift apart.
 *
 * The restore runs in a nested mutation, so its own end-of-mutation work runs before the reads here.
 * Only the first step of each job runs in the request. A big delete or a job that waits for another
 * one is not finished, and the preview says so.
 */
export const preview_restore = internalMutation({
	args: {
		force: v.optional(v.boolean()),
		principal: restore_principal_validator,
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		paths: v.array(v.string()),
		nodes: v.array(v.object({ nodeId: v.string(), archiveOperationId: v.string() })),
		onConflict: v.union(v.literal("keep_both"), v.literal("skip")),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const restored = (await ctx.runMutation(internal.public_api_files_organize.restore_items, {
			...args,
			requestId: null,
		})) as restore_items_Result;
		const jobs: RestorePreview["jobs"] = [];
		// A plugin reads its jobs with the Restore authority that the nested restore just checked, so its
		// preview needs no file read capability. It reads only the jobs that this restore returned.
		if (args.principal.kind === "plugin_run") {
			const pluginRun = await ctx.db.get("plugins_event_runs", args.principal.runId);
			if (!pluginRun?.filePairId) {
				throw should_never_happen("A restore preview has no plugin pair", { runId: args.principal.runId });
			}
			// Made after the restore's writes, so no answer comes from before them.
			const checker = access_control_create_file_checker(ctx, {
				...args,
				subject: { kind: "plugin_pair", pairId: pluginRun.filePairId },
			});
			for (const jobId of restored.jobIds) {
				const job = await db_get_plugin_restore_job(ctx, {
					installationId: pluginRun.installationId,
					filePairId: pluginRun.filePairId,
					userId: args.userId,
					workspaceId: args.workspaceId,
					jobId,
					cursor: null,
					paginate: false,
					checker,
				});
				if (!job) throw should_never_happen("A restore job of this request is missing", { jobId });
				const { jobId: _jobId, isDone, continueCursor: _continueCursor, ...preview } = job;
				jobs.push({ ...preview, hasMoreItems: !isDone });
			}
		} else {
			for (const jobId of restored.jobIds) {
				const job = (await ctx.runQuery(internal.public_api_files_organize.get_job, {
					credentialId: args.principal.credentialId,
					workspaceId: args.workspaceId,
					userId: args.userId,
					jobId,
					cursor: null,
				})) as get_job_Result;
				if (!job) throw should_never_happen("A restore job of this request is missing", { jobId });
				// The job id names nothing after the rollback, so leave it out.
				const { jobId: _jobId, refusedCursor, ...preview } = job;
				jobs.push({ ...preview, hasMoreItems: refusedCursor !== null });
			}
		}
		// Keep this throw. Returning would save the restore.
		throw convex_error({
			message: "Restore preview rolled back",
			data: { kind: "restore_preview", preview: { isDone: restored.isDone, refused: restored.refused, jobs } },
		});
	},
});

type RestorePreview = {
	isDone: boolean;
	refused: restore_items_Result["refused"];
	jobs: Array<
		| (Omit<NonNullable<get_job_Result>, "jobId" | "refusedCursor"> & { hasMoreItems: boolean })
		| (Omit<
				NonNullable<Awaited<ReturnType<typeof db_get_plugin_restore_job>>>,
				"jobId" | "isDone" | "continueCursor"
		  > & {
				hasMoreItems: boolean;
		  })
	>;
};

const restore_body_validator = z
	.object({
		force: z.boolean().optional(),
		paths: z.array(z.string()).min(1).optional(),
		/**
		 * Items from `files/trash/list`, by id. Use it when several deleted items have one path.
		 */
		nodes: z
			.array(z.object({ nodeId: z.string().min(1).max(64), archiveOperationId: z.string().min(1).max(64) }).strict())
			.min(1)
			.optional(),
		onConflict: z.union([z.literal("keep_both"), z.literal("skip")]).optional(),
		/**
		 * Run the restore and undo it, to see what it would do. Nothing is saved.
		 */
		dryRun: z.boolean().optional(),
		/**
		 * Send the same `requestId` and body again to retry safely. The answer then names the same jobs.
		 * Required unless `dryRun` is true.
		 */
		requestId: z.string().min(1).max(64).optional(),
	})
	.strict();

export type public_api_files_organize_http_restore_Body = z.infer<typeof restore_body_validator>;

export async function public_api_files_organize_http_restore(args: {
	ctx: ActionCtx;
	request: Request;
	path: "/api/v1/files/restore";
}) {
	const { ctx, request, path } = args;

	const auth = await public_api_authorize_request({
		ctx,
		request,
		requiredScope: ["files:write", "files:restore"],
		allowedKinds: ["user_api_key", "plugin_run"],
		route: path,
	});
	if (auth._nay) {
		return auth._nay;
	}
	const { principal, pluginCallId, presentedToken } = auth._yay;

	// A run fails if a claimed call stays open. So every answer below closes the call after the iife
	// returns, and an unexpected error closes it before it goes on.
	const response = await (async (/* iife */) => {
		// The shared auth passes a caller that holds any one of the scopes above. So an upload run with only
		// `files:write` passes it too. Check the one scope each caller kind needs.
		const scopes: readonly public_api_Scope[] = principal.scopes;
		if (!scopes.includes(principal.kind === "plugin_run" ? "files:restore" : "files:write")) {
			return { status: 403, body: { message: "Permission denied", errorCode: "permission_denied" } } as const;
		}

		const body = await server_request_json_parse_and_validate(request, restore_body_validator);
		if (body._nay) {
			return { status: 400, body: { message: body._nay.message, errorCode: "invalid_input" } } as const;
		}
		const dryRun = body._yay.dryRun === true;
		if ((body._yay.paths === undefined) === (body._yay.nodes === undefined)) {
			return { status: 400, body: { message: "Send either paths or nodes.", errorCode: "invalid_input" } } as const;
		}
		// A dry run saves nothing, so there is nothing to retry.
		if (dryRun && body._yay.requestId !== undefined) {
			return { status: 400, body: { message: "A dry run takes no requestId.", errorCode: "invalid_input" } } as const;
		}
		if (!dryRun && body._yay.requestId === undefined) {
			return { status: 400, body: { message: "requestId is required.", errorCode: "invalid_input" } } as const;
		}
		// Count the items here, not in the schema, so the answer names the limit.
		if ((body._yay.paths ?? body._yay.nodes ?? []).length > RESTORE_MAX_ITEMS) {
			return {
				status: 400,
				body: {
					message: `Restore at most ${RESTORE_MAX_ITEMS} items at once. Split the list into several calls.`,
					errorCode: "invalid_input",
				},
			} as const;
		}
		const nodes = body._yay.nodes ?? [];
		for (const [index, node] of nodes.entries()) {
			if (nodes.findIndex((other) => other.nodeId === node.nodeId) !== index) {
				return {
					status: 400,
					body: { message: "Duplicate node in batch", errorCode: "invalid_input", nodeId: node.nodeId },
				} as const;
			}
		}

		const paths: string[] = [];
		for (const rawPath of body._yay.paths ?? []) {
			if (!rawPath.startsWith("/")) {
				return {
					status: 400,
					body: { message: "Path must be absolute.", errorCode: "invalid_input", path: rawPath },
				} as const;
			}
			const normalized = server_path_normalize(rawPath);
			if (normalized === "/") {
				return {
					status: 400,
					body: { message: "Path must not be the workspace root.", errorCode: "invalid_input", path: rawPath },
				} as const;
			}
			if (paths.includes(normalized)) {
				return {
					status: 400,
					body: { message: "Duplicate path in batch", errorCode: "invalid_input", path: rawPath },
				} as const;
			}
			paths.push(normalized);
		}

		// One token per call. The restore job also charges the person's tree-write bucket.
		const rateLimit = await rate_limiter_limit_by_key(ctx, {
			name: "public_api_files_write_bulk",
			key: `${principal.kind}:${principal.principalKey}`,
		});
		if (rateLimit) {
			return {
				status: 429,
				body: { message: rateLimit.message, errorCode: "rate_limited", retryAfterMs: rateLimit.retryAfterMs },
			} as const;
		}

		if (principal.kind === "plugin_run" && !pluginCallId) {
			throw should_never_happen("A plugin restore has no claimed call", { runId: principal.runId });
		}
		const restoreArgs = {
			// The mutation checks the run's token and claimed call again, so pass the token's hash only.
			principal:
				principal.kind === "plugin_run"
					? {
							kind: "plugin_run" as const,
							runId: principal.runId,
							callId: pluginCallId!,
							tokenHash: await crypto_sha256_hex(presentedToken),
						}
					: { kind: "user_api_key" as const, credentialId: principal.credentialId },
			force: body._yay.force === true,
			organizationId: principal.organizationId,
			workspaceId: principal.workspaceId,
			userId: public_api_visibility_user_id(principal),
			paths,
			nodes,
			// Keep both never loses an item, and the app asks nothing for an API job.
			onConflict: body._yay.onConflict ?? "keep_both",
		};
		let result: restore_items_Result;
		try {
			if (dryRun) {
				await ctx.runMutation(internal.public_api_files_organize.preview_restore, restoreArgs);
				throw should_never_happen("A restore preview returned instead of rolling back");
			}
			result = (await ctx.runMutation(internal.public_api_files_organize.restore_items, {
				...restoreArgs,
				requestId: body._yay.requestId!,
			})) as restore_items_Result;
		} catch (error) {
			if (
				dryRun &&
				error instanceof ConvexError &&
				z.object({ data: z.object({ kind: z.literal("restore_preview") }) }).safeParse(error.data).success
			) {
				// Only `preview_restore` throws this kind, and a mutation error crosses `runMutation` unchanged, so
				// trust the `RestorePreview` shape here.
				const { preview } = (error.data as { data: { preview: RestorePreview } }).data;
				return {
					status: 200,
					body: {
						dryRun: true as const,
						// False when a job did not end in the first step: its later results are unknown.
						complete: preview.isDone,
						refused: preview.refused,
						jobs: preview.jobs,
					},
					headers: { "Cache-Control": "no-store" },
				} as const;
			}
			const failure =
				error instanceof ConvexError
					? z.object({ message: z.string(), data: restore_failure_validator }).safeParse(error.data)
					: null;
			if (!failure?.success) throw error;
			const { message, data } = failure.data;
			if (data.status === 401) {
				return { status: 401, body: { message, errorCode: data.errorCode } } as const;
			}
			if (data.status === 403) {
				return { status: 403, body: { message, errorCode: data.errorCode } } as const;
			}
			if (data.status === 409) {
				return { status: 409, body: { message, errorCode: data.errorCode } } as const;
			}
			return {
				status: 429,
				body: { message, errorCode: data.errorCode, retryAfterMs: data.retryAfterMs },
			} as const;
		}
		return {
			status: 200,
			body: result,
			headers: { "Cache-Control": "no-store" },
		} as const;
	})().catch(async (error: unknown) => {
		await public_api_settle_plugin_call_best_effort(ctx, {
			callId: pluginCallId,
			status: "failed",
			responseStatus: 500,
			errorCode: "internal_error",
			errorMessage: "Failed to restore",
		});
		throw error;
	});

	if (response.status === 200) {
		await public_api_settle_plugin_call_best_effort(ctx, {
			callId: pluginCallId,
			status: "succeeded",
			responseStatus: 200,
		});
	} else {
		await public_api_settle_plugin_call_best_effort(ctx, {
			callId: pluginCallId,
			status: "failed",
			responseStatus: response.status,
			errorCode: response.body.errorCode,
			errorMessage: response.body.message,
		});
	}
	return response;
}

// One selection page of the transfer job, so the whole selection is sent and sealed in one request.
const TRANSFER_MAX_PATHS = files_TRANSFER_SELECTION_PAGE_SIZE;

// One object per status, so the HTTP action can tie each code to its status.
const transfer_failure_validator = z.discriminatedUnion("status", [
	z.object({ path: z.string().optional(), status: z.literal(400), errorCode: z.literal("invalid_input") }),
	z.object({ path: z.string().optional(), status: z.literal(401), errorCode: z.literal("unauthenticated") }),
	z.object({ path: z.string().optional(), status: z.literal(403), errorCode: z.literal("permission_denied") }),
	z.object({
		path: z.string().optional(),
		status: z.literal(409),
		errorCode: z.enum([
			"request_id_reused",
			"update_required",
			"transfer_busy",
			"read_only",
			"not_ready",
			"move_busy",
			"shared",
			"conflict",
		]),
		reason: unshared_refusal_reason_validator.optional(),
	}),
	z.object({
		path: z.string().optional(),
		status: z.literal(429),
		errorCode: z.literal("rate_limited"),
		retryAfterMs: z.number(),
	}),
]);

/**
 * Move or copy the named paths with the app's transfer job, like `mv` and `cp`. A `from` path that is
 * missing or locked is refused alone, and the job starts with the other paths.
 */
export const transfer_paths = internalMutation({
	args: {
		force: v.optional(v.boolean()),
		credentialId: v.id("api_credentials"),
		organizationId: v.id("organizations"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		kind: v.union(v.literal("move"), v.literal("copy")),
		/** Absolute, normalized paths, not the root. A trailing "/" means it must be a folder. */
		from: v.array(v.string()),
		/**
		 * An absolute, normalized path. The root means "into the root folder". A trailing "/" means it
		 * must be an existing folder.
		 */
		to: v.string(),
		onConflict: v.union(v.literal("error"), v.literal("replace"), v.literal("skip")),
		requestId: v.string(),
		/** Only a Move takes it. A Copy does not check it at its steps, so the route refuses it. */
		unsharedOnly: v.optional(v.boolean()),
		moveIntent: v.optional(
			v.object({
				sourceNodeIds: v.array(v.string()),
				parentNodeId: v.string(),
				kind: v.union(v.literal("rename"), v.literal("into")),
			}),
		),
	},
	returns: v.object({
		jobId: v.union(v.id("activities"), v.null()),
		isDone: v.boolean(),
		refused: v.array(
			v.object({ path: v.string(), message: v.string(), errorCode: files_refused_error_code_validator }),
		),
	}),
	handler: async (ctx, args) => {
		const fail = (failArgs: z.infer<typeof transfer_failure_validator> & { message: string }) => {
			const { message, ...data } = failArgs;
			return convex_error({ message, data });
		};

		const revalidated = await public_api_db_revalidate_file_write_principal(ctx, {
			organizationId: args.organizationId,
			workspaceId: args.workspaceId,
			userId: args.userId,
			principalRef: { kind: "user_api_key", credentialId: args.credentialId },
			force: args.force === true,
			path: args.to,
			eachPathChecked: true,
			now: Date.now(),
		});
		if (revalidated._nay) {
			const { message } = revalidated._nay;
			if (message === "Unauthenticated") {
				throw fail({ message, status: 401, errorCode: "unauthenticated" });
			}
			throw fail({ message, status: 403, errorCode: "permission_denied" });
		}
		const { subject } = revalidated._yay.writeContext;

		const membership = await ctx.db
			.query("organizations_workspaces_users")
			.withIndex("by_active_user_organization_workspace", (q) =>
				q
					.eq("active", true)
					.eq("userId", args.userId)
					.eq("organizationId", args.organizationId)
					.eq("workspaceId", args.workspaceId),
			)
			.first();
		if (!membership) {
			throw fail({ message: "Unauthenticated", status: 401, errorCode: "unauthenticated" });
		}

		// Look for an earlier run first: after a finished Move, the `from` paths no longer exist. The key's
		// id in the request id keeps it apart from the app's and the agent's request ids.
		const requestId = `api:${args.credentialId}:${args.requestId}`;
		const { moveIntent } = args;
		const inputHash = await crypto_sha256_hex(
			JSON.stringify([
				args.kind,
				args.from,
				args.to,
				args.onConflict,
				...(args.force === true ? [true] : []),
				...(args.unsharedOnly === true ? ["unsharedOnly"] : []),
				...(moveIntent ? [moveIntent.sourceNodeIds, moveIntent.parentNodeId, moveIntent.kind] : []),
			]),
		);
		const previous = await ctx.db
			.query("files_transfer_runs")
			.withIndex("by_user_workspace_request", (q) =>
				q.eq("userId", args.userId).eq("workspaceId", args.workspaceId).eq("requestId", requestId),
			)
			.unique();
		if (previous) {
			if (previous.origin.kind !== "api" || previous.origin.inputHash !== inputHash) {
				throw fail({
					message: "This requestId was already used for another request. Send a new requestId.",
					status: 409,
					errorCode: "request_id_reused",
				});
			}
			const activity = await files_transfer_status_db_require_activity(ctx, previous._id);
			return {
				jobId: activity._id,
				isDone: !activities_is_active(activity.status),
				refused: previous.origin.refused,
			};
		}

		if (args.unsharedOnly && !moveIntent) {
			throw fail({
				message: "Update your client. A protected Move needs the original item IDs, parent ID and destination kind.",
				status: 409,
				errorCode: "update_required",
			});
		}
		if (moveIntent && (!args.unsharedOnly || args.kind !== "move" || args.onConflict !== "error")) {
			throw fail({
				message: "Use moveIntent with unsharedOnly and onConflict set to error.",
				status: 400,
				errorCode: "invalid_input",
			});
		}

		const checkUnshared = files_db_create_unshared_checker(ctx, args);
		const unsharedWorkspace = await checkUnshared(null);
		if (unsharedWorkspace._nay) {
			throw fail({ message: unsharedWorkspace._nay.message, ...get_unshared_failure(unsharedWorkspace._nay.name) });
		}

		// Resolve each path as the key. Locked answers "Permission denied", never "Not found". The job
		// would stop for one bad source, so a bad one is refused here and the others still go.
		const refused: Array<{
			path: string;
			message: string;
			errorCode: Infer<typeof files_refused_error_code_validator>;
		}> = [];
		const sources: Array<{ kind: "saved"; id: Id<"files_nodes"> }> = [];
		const sourcePaths: string[] | undefined = moveIntent ? [] : undefined;
		for (const [index, path] of args.from.entries()) {
			const mustBeFolder = path.endsWith("/");
			const access = await files_db_get_path_access(ctx, {
				...args,
				subject,
				path: mustBeFolder ? path.slice(0, -1) : path,
			});
			if (access.status !== "found") {
				refused.push(
					access.status === "locked"
						? { path, message: "Permission denied", errorCode: "permission_denied" }
						: { path, message: "Not found", errorCode: "not_found" },
				);
				continue;
			}
			// Like `mv file.md/ dest`, a trailing "/" refuses a file.
			if (mustBeFolder && access.node.kind !== "folder") {
				refused.push({ path, message: "Not a folder", errorCode: "conflict" });
				continue;
			}
			const unshared = await checkUnshared(access.node);
			if (unshared._nay) {
				refused.push({ path, message: unshared._nay.message, errorCode: "shared" });
				continue;
			}
			if (moveIntent && moveIntent.sourceNodeIds[index] !== access.node._id) {
				throw fail({ message: "The item at this path changed.", status: 409, errorCode: "conflict", path });
			}
			sources.push({ kind: "saved", id: access.node._id });
			sourcePaths?.push(access.node.path);
		}
		if (sources.length === 0) {
			return { jobId: null, isDone: true, refused };
		}

		// Read `to` like `mv` and `cp`: an existing folder takes the items inside it. Otherwise it is the
		// new path of the one item, which is also how a rename works.
		const get_folder_access = async (path: string) =>
			path === "/"
				? ({ status: "found", node: null } as const)
				: await files_db_get_path_access(ctx, { ...args, subject, path });
		const toMustBeFolder = args.to.length > 1 && args.to.endsWith("/");
		const toPath = toMustBeFolder ? args.to.slice(0, -1) : args.to;
		const destination = await get_folder_access(toPath);
		if (destination.status === "locked") {
			throw fail({ message: "Permission denied", status: 403, errorCode: "permission_denied", path: args.to });
		}

		let targetPath = toPath;
		// The folder the items land in, or null for the root.
		let targetParent: Doc<"files_nodes"> | null = null;
		let targetName: string | null = null;
		if (destination.status === "found" && (!destination.node || destination.node.kind === "folder")) {
			targetParent = destination.node;
		} else {
			// Count the paths the caller sent, not the ones left after refusals, so a refused path never
			// turns "put inside" into "rename".
			if (args.from.length !== 1) {
				throw fail({
					message: "To move or copy several paths, `to` must be an existing folder.",
					status: 400,
					errorCode: "invalid_input",
					path: args.to,
				});
			}
			if (toMustBeFolder) {
				throw fail({
					message: '`to` ends with "/", so it must be an existing folder.',
					status: 409,
					errorCode: "conflict",
					path: args.to,
				});
			}

			const segments = path_extract_segments_from(toPath);
			targetName = segments.at(-1)!;
			targetPath = `/${segments.slice(0, -1).join("/")}`;
			const parent = await get_folder_access(targetPath);
			if (parent.status === "locked") {
				throw fail({ message: "Permission denied", status: 403, errorCode: "permission_denied", path: args.to });
			}
			// Unlike the agent's `cp`, a copy here does not make missing folders. See `files_transfer_db_start_for_api`.
			if (parent.status === "missing") {
				throw fail({
					message: "The folder above `to` does not exist. Make it with files/mkdir, then try again.",
					status: 409,
					errorCode: "conflict",
					path: args.to,
				});
			}
			if (parent.node?.kind === "file") {
				throw fail({
					message: "A file is in the way on this path. Rename or move it, or pick another path.",
					status: 409,
					errorCode: "conflict",
					path: args.to,
				});
			}
			targetParent = parent.node;

			// Only a requested new name needs validation. An existing name keeps its spelling.
			if (destination.status === "missing") {
				const source = (await ctx.db.get("files_nodes", sources[0]!.id))!;
				const invalidNameMessage = public_api_get_invalid_name_message(source.kind, targetName);
				if (invalidNameMessage) {
					throw fail({ message: invalidNameMessage, status: 400, errorCode: "invalid_input", path: args.to });
				}
			}
		}

		const unsharedTarget = await checkUnshared(targetParent);
		if (unsharedTarget._nay) {
			throw fail({
				message: unsharedTarget._nay.message,
				...get_unshared_failure(unsharedTarget._nay.name),
				path: args.to,
			});
		}

		if (
			moveIntent &&
			(moveIntent.parentNodeId !== (targetParent?._id ?? files_ROOT_ID) ||
				moveIntent.kind !== (targetName === null ? "into" : "rename"))
		) {
			throw fail({ message: "The destination changed.", status: 409, errorCode: "conflict", path: args.to });
		}

		const started = await files_transfer_db_start_for_api(ctx, {
			force: args.force === true,
			membership,
			requestId,
			kind: args.kind,
			sources,
			sourcePaths,
			targetParent: targetParent ? { kind: "saved", id: targetParent._id } : { kind: "root" },
			targetPath,
			targetName,
			// Like the agent's `mv` and `cp`. Nobody can answer a question for an API job, so never "ask".
			conflictPolicy:
				args.kind === "copy"
					? { file: args.onConflict, folder: "merge" }
					: { file: args.onConflict, folder: args.onConflict === "skip" ? "skip" : "error" },
			origin: {
				kind: "api",
				credentialId: args.credentialId,
				inputHash,
				unsharedOnly: args.unsharedOnly,
				moveIntentVerified: moveIntent ? true : undefined,
				refused,
			},
		});
		if (started._nay) {
			const { name, message } = started._nay;
			if (name === "busy") {
				throw fail({
					// Do not name the other job: this key may not read it.
					message: "A transfer is already running in this workspace. Wait for it to finish, then try again.",
					status: 409,
					errorCode: "transfer_busy",
				});
			}
			// The job saw the request id with another body after the check above.
			if (name === "request_changed") {
				throw fail({ message, status: 409, errorCode: "request_id_reused" });
			}
			if (name === "rate_limited") {
				throw fail({ message, status: 429, errorCode: "rate_limited", retryAfterMs: started._nay.data.retryAfterMs });
			}
			if (message === "Permission denied") {
				throw fail({ message, status: 403, errorCode: "permission_denied" });
			}
			// A Read-only target answers 409, like `files/write`.
			if (name === "read_only") {
				throw fail({ message, status: 409, errorCode: "read_only" });
			}
			throw fail({ message, status: 400, errorCode: "invalid_input" });
		}

		return { jobId: started._yay.activityId, isDone: false, refused };
	},
});

type transfer_paths_Result =
	typeof transfer_paths extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

const transfer_body_validator = z
	.object({
		force: z.boolean().optional(),
		from: z.array(z.string()).min(1),
		to: z.string(),
		onConflict: z.union([z.literal("error"), z.literal("replace"), z.literal("skip")]).optional(),
		/**
		 * Send the same `requestId` and body again to retry safely. The answer then names the same job.
		 */
		requestId: z.string().min(1).max(64),
	})
	.strict();

const move_body_validator = transfer_body_validator.extend({
	/**
	 * Move only while no other person can open the workspace. The job checks it again until it is saved.
	 */
	unsharedOnly: z.boolean().optional(),
	/** Required with unsharedOnly. Use "root" for the workspace root. */
	moveIntent: z
		.object({
			sourceNodeIds: z.array(z.string().min(1)).min(1),
			parentNodeId: z.string().min(1),
			kind: z.union([z.literal("rename"), z.literal("into")]),
		})
		.strict()
		.optional(),
});

export type public_api_files_organize_http_move_Body = z.infer<typeof move_body_validator>;

export type public_api_files_organize_http_copy_Body = z.infer<typeof transfer_body_validator>;

export async function public_api_files_organize_http_transfer(args: {
	ctx: ActionCtx;
	request: Request;
	path: "/api/v1/files/move" | "/api/v1/files/copy";
}) {
	const { ctx, request, path } = args;
	const kind = path === "/api/v1/files/move" ? "move" : "copy";

	const auth = await public_api_authorize_request({
		ctx,
		request,
		requiredScope: "files:write" satisfies public_api_Scope,
		allowedKinds: ["user_api_key"],
		route: path,
	});
	if (auth._nay) {
		return auth._nay;
	}
	const principal = auth._yay.principal;
	const principalScopes: readonly public_api_Scope[] = principal.scopes;
	// A copy reads its sources and writes their bytes again, so it needs the scopes a read and a
	// download need. The job checks them again at each step.
	if (kind === "copy" && !(principalScopes.includes("files:read") && principalScopes.includes("files:download"))) {
		return {
			status: 403,
			body: {
				message: "Copy needs an API key with the files:read and files:download scopes.",
				errorCode: "permission_denied",
			},
		} as const;
	}

	const body_validator: z.ZodType<public_api_files_organize_http_move_Body> =
		kind === "move" ? move_body_validator : transfer_body_validator;
	const body = await server_request_json_parse_and_validate(request, body_validator);
	if (body._nay) {
		return { status: 400, body: { message: body._nay.message, errorCode: "invalid_input" } } as const;
	}
	// Count the paths here, not in the schema, so the answer names the limit.
	if (body._yay.from.length > TRANSFER_MAX_PATHS) {
		return {
			status: 400,
			body: {
				message: `${kind === "move" ? "Move" : "Copy"} at most ${TRANSFER_MAX_PATHS} paths at once. Split the list into several calls.`,
				errorCode: "invalid_input",
			},
		} as const;
	}

	if (body._yay.moveIntent?.kind === "rename" && body._yay.to.trimEnd() !== body._yay.to) {
		return {
			status: 400,
			body: { message: "Remove the space at the end of the name.", errorCode: "invalid_input" },
		} as const;
	}
	if (body._yay.moveIntent && body._yay.moveIntent.sourceNodeIds.length !== body._yay.from.length) {
		return { status: 400, body: { message: "Send one ID per source.", errorCode: "invalid_input" } } as const;
	}

	const from: string[] = [];
	const fromPaths = new Set<string>();
	for (const rawPath of body._yay.from) {
		if (!rawPath.startsWith("/")) {
			return {
				status: 400,
				body: { message: "Path must be absolute.", errorCode: "invalid_input", path: rawPath },
			} as const;
		}
		const normalized = server_path_normalize(rawPath);
		if (normalized === "/") {
			return {
				status: 400,
				body: { message: "Path must not be the workspace root.", errorCode: "invalid_input", path: rawPath },
			} as const;
		}
		if (fromPaths.has(normalized)) {
			return {
				status: 400,
				body: { message: "Duplicate path in batch", errorCode: "invalid_input", path: rawPath },
			} as const;
		}
		fromPaths.add(normalized);
		// Keep a trailing "/": like in `mv`, it says the path must be a folder.
		from.push(rawPath.endsWith("/") ? `${normalized}/` : normalized);
	}
	if (!body._yay.to.startsWith("/")) {
		return {
			status: 400,
			body: { message: "Path must be absolute.", errorCode: "invalid_input", path: body._yay.to },
		} as const;
	}

	// One token per call. The transfer job also charges the person's tree-write bucket.
	const rateLimit = await rate_limiter_limit_by_key(ctx, {
		name: "public_api_files_write_bulk",
		key: `${principal.kind}:${principal.principalKey}`,
	});
	if (rateLimit) {
		return {
			status: 429,
			body: { message: rateLimit.message, errorCode: "rate_limited", retryAfterMs: rateLimit.retryAfterMs },
		} as const;
	}

	let result: transfer_paths_Result;
	try {
		result = (await ctx.runMutation(internal.public_api_files_organize.transfer_paths, {
			credentialId: principal.credentialId,
			force: body._yay.force === true,
			organizationId: principal.organizationId,
			workspaceId: principal.workspaceId,
			userId: principal.userId,
			kind,
			from,
			// Keep a trailing "/" on `to`: like in `mv`, it says `to` must be an existing folder.
			to: `${server_path_normalize(body._yay.to)}${body._yay.to.length > 1 && body._yay.to.endsWith("/") ? "/" : ""}`,
			// Like `mv` and `cp`: a move stops at a name that is taken, a copy replaces the file there.
			onConflict: body._yay.onConflict ?? (kind === "move" ? "error" : "replace"),
			requestId: body._yay.requestId,
			unsharedOnly: body._yay.unsharedOnly,
			moveIntent: body._yay.moveIntent,
		})) as transfer_paths_Result;
	} catch (error) {
		const failure =
			error instanceof ConvexError
				? z.object({ message: z.string(), data: transfer_failure_validator }).safeParse(error.data)
				: null;
		if (!failure?.success) throw error;
		const { message, data } = failure.data;
		// Branch per status and read the code inside the branch. Then the route types tie each code to
		// its own status.
		if (data.status === 400) {
			return { status: 400, body: { message, errorCode: data.errorCode, path: data.path } } as const;
		}
		if (data.status === 401) {
			return { status: 401, body: { message, errorCode: data.errorCode, path: data.path } } as const;
		}
		if (data.status === 403) {
			return { status: 403, body: { message, errorCode: data.errorCode, path: data.path } } as const;
		}
		if (data.status === 409) {
			return {
				status: 409,
				body: {
					message,
					errorCode: data.errorCode,
					path: data.path,
					...(data.reason ? { reason: data.reason } : {}),
				},
			} as const;
		}
		return {
			status: 429,
			body: { message, errorCode: data.errorCode, path: data.path, retryAfterMs: data.retryAfterMs },
		} as const;
	}
	return {
		status: 200,
		body: result,
		headers: { "Cache-Control": "no-store" },
	} as const;
}

// Refused items of a move or copy job, or renamed and skipped items of a restore, per `jobs/get` page.
const JOB_REFUSED_PAGE_SIZE = 100;

/**
 * Read a job that this API key started, like the app's job card. Another key of the same person
 * gets null, so a rotated key cannot read the old key's jobs.
 */
export const get_job = internalQuery({
	args: {
		credentialId: v.id("api_credentials"),
		workspaceId: v.id("organizations_workspaces"),
		userId: v.id("users"),
		jobId: v.string(),
		/** From `refusedCursor` of the last page. */
		cursor: v.union(v.string(), v.null()),
	},
	returns: v.union(
		v.object({
			jobId: v.id("activities"),
			kind: v.union(v.literal("delete"), v.literal("restore"), v.literal("move"), v.literal("copy")),
			status: app_convex_schema.tables.activities.validator.fields.status,
			progress: app_convex_schema.tables.activities.validator.fields.progress,
			errorMessage: v.union(v.string(), v.null()),
			refused: v.array(
				v.union(
					v.object({
						path: v.union(v.string(), v.null()),
						message: v.string(),
						errorCode: files_refused_error_code_validator,
					}),
					// A restore that named its items by node id.
					v.object({
						nodeId: v.string(),
						path: v.union(v.string(), v.null()),
						message: v.string(),
						errorCode: files_refused_error_code_validator,
					}),
				),
			),
			/**
			 * Only Restore lists the names chosen by Keep both.
			 */
			renamed: v.array(v.object({ path: v.string(), newPath: v.string() })),
			/** Set when more refused or renamed items follow. Send it back as `cursor`. */
			refusedCursor: v.union(v.string(), v.null()),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const activityId = ctx.db.normalizeId("activities", args.jobId);
		const activity = activityId ? await ctx.db.get("activities", activityId) : null;
		if (activity?.source.kind === "files_transfer_run") {
			const run = await ctx.db.get("files_transfer_runs", activity.source.id);
			if (
				!run ||
				run.origin.kind !== "api" ||
				run.origin.credentialId !== args.credentialId ||
				run.userId !== args.userId ||
				run.workspaceId !== args.workspaceId
			)
				return null;

			// Refused items come in two parts, each read by its index in item order: items that failed,
			// then items skipped because the person cannot open them. The cursor says the part and the
			// last order read, so a page costs the same for a small job and a huge one.
			const [part, afterOrder] = args.cursor ? args.cursor.split(":") : ["failed", "-1"];
			const after = Number(afterOrder);
			const items =
				part === "failed"
					? await ctx.db
							.query("files_transfer_items")
							.withIndex("by_run_state_order", (q) => q.eq("runId", run._id).eq("state", "failed").gt("order", after))
							.take(JOB_REFUSED_PAGE_SIZE)
					: await ctx.db
							.query("files_transfer_items")
							.withIndex("by_run_skipReason_order", (q) =>
								q.eq("runId", run._id).eq("skipReason", "permission_denied").gt("order", after),
							)
							.take(JOB_REFUSED_PAGE_SIZE);
			const hasDenied =
				part === "failed" &&
				items.length < JOB_REFUSED_PAGE_SIZE &&
				(await ctx.db
					.query("files_transfer_items")
					.withIndex("by_run_skipReason_order", (q) => q.eq("runId", run._id).eq("skipReason", "permission_denied"))
					.first()) !== null;
			const refusedCursor =
				items.length === JOB_REFUSED_PAGE_SIZE ? `${part}:${items.at(-1)!.order}` : hasDenied ? "denied:-1" : null;

			return {
				jobId: activity._id,
				kind: run.kind,
				status: activity.status,
				progress: activity.progress,
				errorMessage: activity.errorMessage,
				// The paths refused before the job started come first, on the first page only. A locked item
				// keeps its name, like a locked row in its folder.
				refused: [
					...(args.cursor ? [] : run.origin.refused),
					...items.map((item) =>
						part === "failed"
							? ({
									path: item.sourcePath,
									message: item.errorMessage ?? "Failed",
									// Keep the refusal that tells the caller to stop sending this item.
									errorCode:
										item.errorCode === "permission_denied" || item.errorCode === "shared" ? item.errorCode : "conflict",
								} as const)
							: { path: item.sourcePath, message: "Permission denied", errorCode: "permission_denied" as const },
					),
				],
				// Only Restore uses Keep both. Give the empty list a type so the SDK does not print `never[]`.
				renamed: [] as Array<{ path: string; newPath: string }>,
				refusedCursor,
			};
		}
		if (!activity || activity.source.kind !== "files_archive_run") return null;
		const run = await ctx.db.get("files_archive_runs", activity.source.id);
		if (
			!run ||
			run.credentialId !== args.credentialId ||
			run.userId !== args.userId ||
			run.workspaceId !== args.workspaceId
		)
			return null;

		// A protected delete with pinned targets starts no job if a path fails. Its saved reply
		// repeats the job's refusals under the old paths. Read those by ID, even after a rename.
		const pathRefusals = run.deleteTargets ? [] : (run.apiRequest?.refused ?? []);
		// A forced root has a detail on its own page. Keep only the refusals from before the walk here.
		const refusedItems =
			run.deleteTargets && run.force
				? run.refusedItems.filter((item) => !run.rootNodeIds.includes(item.nodeId))
				: run.refusedItems;
		const nodes = (
			await Promise.all(refusedItems.map((item) => files_saved_placement_db_get_node_place(ctx.db, item.nodeId)))
		).flatMap((node) => (node && node.workspaceId === run.workspaceId ? [node] : []));
		// Only a stopped job needs a recovery item. Read each selected id at its current saved path. A
		// restore keeps at most 100 selected items. The branches the repair detached come as `restore_left`
		// rows below.
		const leftNodes = [];
		if (
			run.kind === "restore" &&
			!args.cursor &&
			activity.status !== "succeeded" &&
			!activities_is_active(activity.status)
		) {
			for (const root of run.restoreRoots) {
				if (run.refusedItems.some((item) => item.nodeId === root.nodeId)) continue;
				const leftNode = await files_archive_runs_db_find_saved_restore_left_node(ctx, { run, root });
				if (leftNode) leftNodes.push(leftNode);
			}
		}
		nodes.push(...leftNodes);
		// Name an item only while the key may still read it, like the app's job card.
		const writeContext = await public_api_credentials_db_get_write_context(ctx, {
			credentialId: args.credentialId,
			userId: args.userId,
		});
		const readableNodes = await access_control_db_filter_readable_file_nodes(ctx, {
			organizationId: run.organizationId,
			workspaceId: run.workspaceId,
			subject: writeContext.subject,
			nodes,
		});
		const pathByNodeId = new Map(readableNodes.map((node) => [node._id, node.path]));

		// A restore lists the items it renamed or skipped for a clash, read by their index in item order.
		// The cursor says the last order read, so a page costs the same for a small job and a huge one.
		const afterOrder = args.cursor ? Number(args.cursor.split(":")[1]) : -1;
		const items = await ctx.db
			.query("files_archive_run_items")
			.withIndex("by_run_order", (q) => q.eq("runId", run._id).gt("order", afterOrder))
			.take(JOB_REFUSED_PAGE_SIZE);

		const forcedRefused = [];
		const leftRefused = [];
		// One checker for the whole page, so its items share the checker's reads.
		const checker = access_control_create_file_checker(ctx, {
			organizationId: run.organizationId,
			workspaceId: run.workspaceId,
			subject: writeContext.subject,
		});
		for (const item of items) {
			if (item.kind === "restore_left") {
				const node = await files_saved_placement_db_get_node(ctx.db, item.nodeId);
				leftRefused.push({
					path: node && (await checker.can(node, "content.read")) ? item.path : null,
					message:
						"The job stopped before this item came back, so it was left in the Trash. If it is still there, restore it to bring it back with the items inside it.",
					errorCode: "conflict" as const,
				});
				continue;
			}
			if (item.kind !== "force_archive") continue;
			const node = await files_saved_placement_db_get_node(ctx.db, item.nodeId);
			const readable = node && (await checker.can(node, "content.read"));
			const root = run.deleteTargets && run.refusedItems.find((root) => root.nodeId === item.nodeId);
			if (readable && root?.refusal.name) {
				forcedRefused.push({
					path: node.path,
					message: root.refusal.message,
					errorCode: get_refusal_error_code(root.refusal),
				});
				continue;
			}
			if (readable && item.reason === "shared") {
				forcedRefused.push({ path: node.path, message: "This item is shared.", errorCode: "shared" as const });
				continue;
			}
			forcedRefused.push(
				!readable || item.reason === "permission"
					? { path: readable ? node.path : null, message: "Permission denied", errorCode: "permission_denied" as const }
					: {
							path: node.path,
							message:
								item.reason === "not_empty"
									? "This folder still holds items that could not be moved to Trash."
									: "This item changed. Try again.",
							errorCode: "conflict" as const,
						},
			);
		}
		return {
			jobId: activity._id,
			kind: run.kind === "archive" ? ("delete" as const) : ("restore" as const),
			status: activity.status,
			progress: activity.progress,
			errorMessage: activity.errorMessage,
			refused: [
				// A delete names at most 200 paths and a restore at most 100, so their refused paths fit on the first page.
				// A restore keeps its request on its last job. A delete also keeps early path refusals;
				// omit exact repeats of the job's refusals below.
				...(args.cursor
					? []
					: [
							...(await db_render_restore_refusals(ctx, { ...run, refused: pathRefusals, checker })).filter(
								(item) =>
									!refusedItems.some(
										(refusedItem) =>
											pathByNodeId.get(refusedItem.nodeId) === item.path &&
											refusedItem.refusal.message === item.message,
									),
							),
							...(await Promise.all(
								refusedItems.map(async (item) => {
									const path = pathByNodeId.get(item.nodeId) ?? null;
									if (run.deleteTargets && path === null) {
										return { path, message: "Permission denied", errorCode: "permission_denied" as const };
									}
									return {
										path,
										message: item.parentId
											? (await files_archive_runs_db_parent_refusal(ctx, checker, item.parentId)).message
											: item.refusal.message,
										errorCode: get_refusal_error_code(item.refusal),
									};
								}),
							)),
						]),
				...leftNodes.flatMap((leftNode) =>
					pathByNodeId.has(leftNode._id)
						? [
								{
									path: pathByNodeId.get(leftNode._id)!,
									message:
										"This item is still in the Trash. Restore it to bring it back with the items inside it that were moved to Trash with it.",
									errorCode: "conflict" as const,
								},
							]
						: [],
				),
				...forcedRefused,
				...leftRefused,
				...items.flatMap((item) =>
					item.kind === "restore" && item.newPath === null
						? [
								{
									path: item.path,
									message: "An item with this name is already there, so this item stays in the Trash.",
									errorCode: "conflict" as const,
								},
							]
						: [],
				),
			],
			renamed: items.flatMap((item) =>
				item.kind === "restore" && item.newPath !== null ? [{ path: item.path, newPath: item.newPath }] : [],
			),
			refusedCursor: items.length === JOB_REFUSED_PAGE_SIZE ? `items:${items.at(-1)!.order}` : null,
		};
	},
});

type get_job_Result =
	typeof get_job extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

/**
 * Read a Restore job that a plugin started, for the same installation and file pair, like the app's job
 * card. Another installation's, pair's, person's or key's job, an app job and a delete job get null. A
 * job of an older plugin version stays readable: only its worker stops on an upgrade. The caller checked
 * who asks: `get_plugin_restore_job`, or the dry run of `files/restore` for the jobs its own nested
 * restore returned.
 *
 * A plugin gets fixed messages only. It gets a path only where its pair can read the item now, checked
 * with the one `checker` of the whole answer. A row it cannot read stays, with null paths.
 */
async function db_get_plugin_restore_job(
	ctx: QueryCtx,
	args: {
		installationId: Id<"plugins_workspace_installations">;
		filePairId: Id<"plugins_file_pairs">;
		userId: Id<"users">;
		workspaceId: Id<"organizations_workspaces">;
		jobId: Id<"activities">;
		/**
		 * The native cursor of the outcome page to read, or null for the first page.
		 */
		cursor: string | null;
		/**
		 * False for the dry run. It reads up to 100 jobs in one mutation, and Convex allows one `paginate`
		 * per function, so it reads only the first page of each job, with `take`.
		 */
		paginate: boolean;
		checker: ReturnType<typeof access_control_create_file_checker>;
	},
) {
	const { checker } = args;
	const isFirstPage = args.cursor === null;

	const activity = await ctx.db.get("activities", args.jobId);
	if (!activity || activity.source.kind !== "files_archive_run") return null;
	const run = await ctx.db.get("files_archive_runs", activity.source.id);
	if (
		!run ||
		run.kind !== "restore" ||
		run.plugin?.installationId !== args.installationId ||
		run.plugin.filePairId !== args.filePairId ||
		run.userId !== args.userId ||
		run.workspaceId !== args.workspaceId
	)
		return null;
	const is_readable = async (node: Doc<"files_nodes"> | null) =>
		node !== null && node.workspaceId === run.workspaceId && (await checker.can(node, "content.read"));

	// Only a stopped job needs a recovery item. Read each selected id at its current saved path. A
	// restore keeps at most 100 selected items. The branches the repair detached come as `restore_left`
	// rows below.
	const leftNodes = [];
	if (isFirstPage && activity.status !== "succeeded" && !activities_is_active(activity.status)) {
		for (const root of run.restoreRoots) {
			if (run.refusedItems.some((item) => item.nodeId === root.nodeId)) continue;
			const leftNode = await files_archive_runs_db_find_saved_restore_left_node(ctx, { run, root });
			if (leftNode) leftNodes.push(leftNode);
		}
	}

	// A plugin's job writes `plugin_restore` and `restore_left` rows only, a page at a time by order. Keep
	// every row of the page, also one the pair cannot read, so a page never needs more reads to fill up.
	// Sort each row into skipped or renamed before hiding its paths, so a hidden Keep both still counts as
	// a rename.
	const outcomes = ctx.db.query("files_archive_run_items").withIndex("by_run_order", (q) => q.eq("runId", run._id));
	const page = args.paginate
		? await outcomes.paginate({ cursor: args.cursor, numItems: JOB_REFUSED_PAGE_SIZE })
		: await outcomes.take(JOB_REFUSED_PAGE_SIZE).then((items) => ({
				page: items,
				isDone: items.length < JOB_REFUSED_PAGE_SIZE,
				// The dry run never reads a second page.
				continueCursor: "",
			}));
	const skipped = [];
	const renamed = [];
	for (const item of page.page) {
		if (item.kind !== "plugin_restore" && item.kind !== "restore_left") continue;
		const isReadable = await is_readable(await files_saved_placement_db_get_node(ctx.db, item.nodeId));
		if (item.kind === "restore_left") {
			skipped.push({
				path: isReadable ? item.path : null,
				message:
					"The job stopped before this item came back, so it was left in the Trash. If it is still there, restore it to bring it back with the items inside it.",
				errorCode: "conflict" as const,
			});
		} else if (item.newPath === null) {
			skipped.push({
				path: isReadable ? item.path : null,
				message: "An item with this name is already there, so this item stays in the Trash.",
				errorCode: "conflict" as const,
			});
		} else {
			renamed.push({ path: isReadable ? item.path : null, newPath: isReadable ? item.newPath : null });
		}
	}

	// The Activity's own message can name items. A plugin gets the fixed message of its code instead.
	const messages: Record<string, string> = files_archive_runs_PLUGIN_RESTORE_MESSAGES;
	const errorCode = activity.errorCode ?? "stopped";
	return {
		jobId: activity._id,
		kind: "restore" as const,
		status: activity.status,
		progress: activity.progress,
		errorMessage:
			activity.errorMessage === null
				? null
				: Object.hasOwn(messages, errorCode)
					? messages[errorCode]!
					: files_archive_runs_PLUGIN_RESTORE_MESSAGES.stopped,
		refused: [
			// The items the request refused at the start come on the first page of its last job only.
			...(isFirstPage && run.apiRequest
				? await db_render_restore_refusals(ctx, {
						organizationId: run.organizationId,
						workspaceId: run.workspaceId,
						refused: run.apiRequest.refused,
						checker,
						pluginRetry: true,
					})
				: []),
			...(isFirstPage
				? await Promise.all(
						run.refusedItems.map(async (item) => ({
							nodeId: item.nodeId,
							path: null,
							message: item.parentId
								? (await files_archive_runs_db_parent_refusal(ctx, checker, item.parentId)).message
								: item.refusal.message,
							errorCode: get_refusal_error_code(item.refusal),
						})),
					)
				: []),
			...(await Promise.all(
				leftNodes.map(async (leftNode) => ({
					path: (await is_readable(leftNode)) ? leftNode.path : null,
					message:
						"This item is still in the Trash. Restore it to bring it back with the items inside it that were moved to Trash with it.",
					errorCode: "conflict" as const,
				})),
			)),
			...skipped,
		],
		renamed,
		isDone: page.isDone,
		// The native cursor of the next page. It can point at a row the plugin cannot read, so the HTTP
		// action seals it before it leaves the server.
		continueCursor: page.continueCursor,
	};
}

/**
 * `files/jobs/get` for a plugin run or page: read one Restore job of the caller's own installation and
 * file pair, one page of its outcomes at a time. A foreign job answers "not_found", like a missing one.
 *
 * Check the caller again here, in the same snapshot as the job. The HTTP auth checked it before, but
 * the token can rotate, the run can end and consent can change since. The HTTP action passes the token
 * hash and `now`, so no clock check runs inside a cached query result. The caller's pair, installation
 * and person come from the stored run or page session, never from the request.
 */
export const get_plugin_restore_job = internalQuery({
	args: {
		principal: v.union(
			v.object({
				kind: v.literal("plugin_run"),
				runId: v.id("plugins_event_runs"),
				callId: v.id("plugins_event_run_calls"),
				tokenHash: v.string(),
			}),
			v.object({ kind: v.literal("plugin_ui"), sessionId: v.id("plugins_ui_sessions"), tokenHash: v.string() }),
		),
		now: v.number(),
		/** Not normalized: it comes from the request body. */
		jobId: v.string(),
		/** The native outcome cursor, opened from the sealed `refusedCursor` of the last page. */
		cursor: v.union(v.string(), v.null()),
	},
	returns: v.union(
		v.object({
			status: v.union(v.literal("unauthenticated"), v.literal("permission_denied"), v.literal("not_found")),
		}),
		v.object({
			status: v.literal("found"),
			job: v.object({
				jobId: v.id("activities"),
				kind: v.literal("restore"),
				status: app_convex_schema.tables.activities.validator.fields.status,
				progress: app_convex_schema.tables.activities.validator.fields.progress,
				errorMessage: v.union(v.string(), v.null()),
				refused: v.array(
					v.union(
						v.object({
							path: v.union(v.string(), v.null()),
							message: v.string(),
							errorCode: files_refused_error_code_validator,
						}),
						v.object({
							nodeId: v.string(),
							path: v.union(v.string(), v.null()),
							message: v.string(),
							errorCode: files_refused_error_code_validator,
						}),
					),
				),
				renamed: v.array(v.object({ path: v.union(v.string(), v.null()), newPath: v.union(v.string(), v.null()) })),
				isDone: v.boolean(),
				continueCursor: v.string(),
			}),
		}),
	),
	handler: async (ctx, args) => {
		const { principal } = args;

		let caller: {
			installation: Doc<"plugins_workspace_installations">;
			filePairId: Id<"plugins_file_pairs">;
			userId: Id<"users">;
		};
		if (principal.kind === "plugin_run") {
			const pluginRun = await ctx.db.get("plugins_event_runs", principal.runId);
			if (!pluginRun || pluginRun.apiTokenHash !== principal.tokenHash) return { status: "unauthenticated" as const };
			const live = await public_api_db_revalidate_live_plugin_run(ctx, {
				organizationId: pluginRun.organizationId,
				workspaceId: pluginRun.workspaceId,
				runId: pluginRun._id,
				now: args.now,
				requiredScope: "files:list",
			});
			if (live._nay) {
				return {
					status:
						live._nay.message === "Unauthenticated" ? ("unauthenticated" as const) : ("permission_denied" as const),
				};
			}
			const { installation, subject } = live._yay;
			const call = await ctx.db.get("plugins_event_run_calls", principal.callId);
			if (
				!call ||
				call.status !== "started" ||
				call.kind !== "api_request" ||
				call.route !== "/api/v1/files/jobs/get" ||
				call.runId !== pluginRun._id ||
				call.organizationId !== pluginRun.organizationId ||
				call.workspaceId !== pluginRun.workspaceId ||
				call.installationId !== installation._id ||
				call.pluginVersionId !== pluginRun.pluginVersionId
			) {
				return { status: "unauthenticated" as const };
			}
			// An upload run's authority ends with the file that started it.
			if (pluginRun.fileNodeId) {
				const source = await files_saved_placement_db_get_node(ctx.db, pluginRun.fileNodeId);
				if (
					!source ||
					source.archiveOperationId !== null ||
					source.organizationId !== pluginRun.organizationId ||
					source.workspaceId !== pluginRun.workspaceId
				) {
					return { status: "unauthenticated" as const };
				}
			}
			// The installation's read consent is checked below for runs and pages alike.
			if (!pluginRun.acceptedCapabilities.includes("workspace.files.read"))
				return { status: "permission_denied" as const };
			caller = { installation, filePairId: subject.pairId, userId: pluginRun.actorUserId };
		} else {
			// A refresh writes a new token hash and a later expiry on the same session doc. So the session id
			// and its expiry alone do not prove that the token the HTTP action saw is still the live one.
			const session = await ctx.db.get("plugins_ui_sessions", principal.sessionId);
			if (!session || session.tokenHash !== principal.tokenHash || session.expiresAt <= args.now) {
				return { status: "unauthenticated" as const };
			}
			const installation = await ctx.db.get("plugins_workspace_installations", session.installationId);
			if (
				!installation ||
				installation.status !== "enabled" ||
				installation.pluginVersionId !== session.pluginVersionId ||
				installation.organizationId !== session.organizationId ||
				installation.workspaceId !== session.workspaceId ||
				!(await plugins_db_get_live_service_account(ctx, { installation, serviceAccountId: session.serviceAccountId }))
			) {
				return { status: "unauthenticated" as const };
			}
			caller = { installation, filePairId: session.filePairId, userId: session.userId };
		}
		const { installation, userId } = caller;

		// The pair by its exact ids and membership lifetime. Guests have no Trash, like on the other plugin
		// Trash doors.
		const pair = await plugins_file_grants_db_validate_pair(ctx, {
			pairId: caller.filePairId,
			installationId: installation._id,
			userId,
		});
		if (!pair) return { status: "unauthenticated" as const };
		const membership = (await ctx.db.get("organizations_workspaces_users", pair.membershipId))!;
		if (
			(
				await access_control_db_authorize_membership(ctx, {
					userAuth: { id: userId },
					membership,
					permission: "content.read",
				})
			)._nay ||
			!installation.acceptedCapabilities.includes("workspace.files.read")
		) {
			return { status: "permission_denied" as const };
		}

		const jobId = ctx.db.normalizeId("activities", args.jobId);
		const job = jobId
			? await db_get_plugin_restore_job(ctx, {
					installationId: installation._id,
					filePairId: pair._id,
					userId,
					workspaceId: pair.workspaceId,
					jobId,
					cursor: args.cursor,
					paginate: true,
					// One checker for the whole answer: outcomes, refusals and the recovery item share its reads.
					checker: access_control_create_file_checker(ctx, {
						organizationId: pair.organizationId,
						workspaceId: pair.workspaceId,
						subject: { kind: "plugin_pair", pairId: pair._id },
					}),
				})
			: null;
		return job ? { status: "found" as const, job } : { status: "not_found" as const };
	},
});

type get_plugin_restore_job_Result =
	typeof get_plugin_restore_job extends RegisteredQuery<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;

const jobs_get_body_validator = z
	.object({
		jobId: z.string().max(64),
		/**
		 * `refusedCursor` from the last page, to read more refused or renamed items. The HTTP action checks
		 * its shape, so a bad cursor answers `invalid_cursor` like on the other routes.
		 */
		cursor: z.string().max(32).nullable().optional(),
	})
	.strict();

export type public_api_files_organize_http_jobs_get_Body = z.infer<typeof jobs_get_body_validator>;

/**
 * A plugin's body. Its `refusedCursor` is sealed, so it has another shape than a key's cursor.
 */
const plugin_jobs_get_body_validator = z
	.object({
		jobId: z.string().max(64),
		// A real cursor is about 1.4 KB. The cap stops a huge string before the server opens it.
		cursor: z.string().max(16384).nullable().optional(),
	})
	.strict();

export async function public_api_files_organize_http_jobs_get(args: {
	ctx: ActionCtx;
	request: Request;
	path: "/api/v1/files/jobs/get";
}) {
	const { ctx, request, path } = args;

	const auth = await public_api_authorize_request({
		ctx,
		request,
		requiredScope: "files:list" satisfies public_api_Scope,
		allowedKinds: ["user_api_key", "plugin_run", "plugin_ui"],
		route: path,
	});
	if (auth._nay) {
		return auth._nay;
	}
	const { principal, pluginCallId, presentedToken } = auth._yay;

	// A plugin reads only Restore jobs of its own installation and pair, with `get_plugin_restore_job`. It
	// never reaches the key's `get_job`, whose saved messages can name items the plugin cannot read.
	if (principal.kind !== "user_api_key") {
		// A run fails if a claimed call stays open. So every answer below closes the call after the iife
		// returns, and an unexpected error closes it before it goes on.
		const response = await (async (/* iife */) => {
			if (principal.subject.kind !== "plugin_pair") {
				return { status: 403, body: { message: "Permission denied", errorCode: "permission_denied" } } as const;
			}
			const body = await server_request_json_parse_and_validate(request, plugin_jobs_get_body_validator);
			if (body._nay) {
				return { status: 400, body: { message: body._nay.message, errorCode: "invalid_input" } } as const;
			}

			// The cursor works only for this job, installation and pair. It does not pin the run or page, so a
			// later run or a page of the same pair can go on reading.
			const scope = JSON.stringify([body._yay.jobId, principal.installationId, principal.subject.pairId]);
			let cursor: string | null = null;
			if (body._yay.cursor != null) {
				const opened = await crypto_open_cursor({ purpose: "files_jobs_get", scope, cursor: body._yay.cursor });
				if (!validate(v.object({ cursor: v.string() }), opened)) {
					// Clients restart with `cursor: null` on this code, like on `files/trash/list`.
					return {
						status: 400,
						body: { message: "This job cursor changed. Start a new page.", errorCode: "invalid_cursor" },
					} as const;
				}
				cursor = opened.cursor;
			}

			if (principal.kind === "plugin_run" && !pluginCallId) {
				throw should_never_happen("A plugin job read has no claimed call", { runId: principal.runId });
			}
			const tokenHash = await crypto_sha256_hex(presentedToken);
			const result = (await ctx.runQuery(internal.public_api_files_organize.get_plugin_restore_job, {
				principal:
					principal.kind === "plugin_run"
						? { kind: "plugin_run", runId: principal.runId, callId: pluginCallId!, tokenHash }
						: { kind: "plugin_ui", sessionId: principal.sessionId, tokenHash },
				now: Date.now(),
				jobId: body._yay.jobId,
				cursor,
			})) as get_plugin_restore_job_Result;
			if (result.status === "unauthenticated") {
				return { status: 401, body: { message: "Unauthenticated", errorCode: "unauthenticated" } } as const;
			}
			if (result.status === "permission_denied") {
				return { status: 403, body: { message: "Permission denied", errorCode: "permission_denied" } } as const;
			}
			// Finished jobs are deleted 7 days after they end, so an old id is not found either.
			if (result.status !== "found") {
				return { status: 404, body: { message: "Job not found", errorCode: "not_found" } } as const;
			}
			const { isDone, continueCursor, ...job } = result.job;
			return {
				status: 200,
				body: {
					...job,
					refusedCursor: isDone
						? null
						: await crypto_seal_cursor({ purpose: "files_jobs_get", scope, payload: { cursor: continueCursor } }),
				},
				headers: { "Cache-Control": "no-store" },
			} as const;
		})().catch(async (error: unknown) => {
			await public_api_settle_plugin_call_best_effort(ctx, {
				callId: pluginCallId,
				status: "failed",
				responseStatus: 500,
				errorCode: "internal_error",
				errorMessage: "Failed to read the job",
			});
			throw error;
		});

		if (response.status === 200) {
			await public_api_settle_plugin_call_best_effort(ctx, {
				callId: pluginCallId,
				status: "succeeded",
				responseStatus: 200,
			});
		} else {
			await public_api_settle_plugin_call_best_effort(ctx, {
				callId: pluginCallId,
				status: "failed",
				responseStatus: response.status,
				errorCode: response.body.errorCode,
				errorMessage: response.body.message,
			});
		}
		return response;
	}

	const body = await server_request_json_parse_and_validate(request, jobs_get_body_validator);
	if (body._nay) {
		return { status: 400, body: { message: body._nay.message, errorCode: "invalid_input" } } as const;
	}
	const cursor = body._yay.cursor ?? null;
	if (cursor !== null && !/^(failed|denied|items):-?\d{1,9}$/u.test(cursor)) {
		return {
			status: 400,
			body: { message: "This job cursor changed. Start a new page.", errorCode: "invalid_cursor" },
		} as const;
	}

	const job = (await ctx.runQuery(internal.public_api_files_organize.get_job, {
		credentialId: principal.credentialId,
		workspaceId: principal.workspaceId,
		userId: principal.userId,
		jobId: body._yay.jobId,
		cursor,
	})) as get_job_Result;
	// Finished jobs are deleted 7 days after they end, so an old id is not found either.
	if (!job) {
		return { status: 404, body: { message: "Job not found", errorCode: "not_found" } } as const;
	}
	return {
		status: 200,
		body: job,
		headers: { "Cache-Control": "no-store" },
	} as const;
}

import type { ActionCtx } from "./_generated/server.js";
import { public_api_http_action, type public_api_http_action_ResponseSpec } from "./public_api_http_action.ts";
import { internal } from "./_generated/api.js";
import type { HttpRouter, RouteSpec } from "convex/server";
import { z } from "zod";
import { ConvexError } from "convex/values";
import type { api_schemas_Main_Path } from "../shared/api-schemas.ts";
import type { public_api_Scope } from "../shared/public-api.ts";
import {
	public_api_authorize_request,
	public_api_is_path_inside_prefix,
	public_api_resolve_live_principal,
	public_api_settle_plugin_call_best_effort,
	public_api_visibility_user_id,
} from "./public_api_http_auth.ts";
import { server_path_normalize, server_request_json_parse_and_validate } from "../server/server-utils.ts";
import type { r2_get_assets_ready_states_Result } from "./r2.ts";
import type { public_api_validate_and_finish_scheduled_file_read_Result } from "./public_api.ts";
import { crypto_sha256_hex } from "../server/crypto-utils.ts";
import { files_saved_list_page } from "../server/files-saved-list.ts";
import { public_api_get_content_version } from "../server/public-api-content-version.ts";
import { files_parse_content_type_prefix, files_ROOT_ID } from "../shared/files.ts";

const FILES_LIST_MAX_ITEMS = 100;

function normalize_extension(extension: string | undefined) {
	const normalized = extension?.trim().replace(/^\./u, "").toLowerCase();
	return normalized ? normalized : undefined;
}

export function public_api_files_list_http_routes(router: { route: HttpRouter["route"] }) {
	return {
		...((/* iife */ path = "/api/v1/files/list" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						const bodyValidator = z
							.object({
								path: z.string().optional(),
								// A real cursor is about 1.4 KB. The cap stops a huge string before the server decodes it.
								cursor: z.string().max(16384).nullable().optional(),
								limit: z.number().int().min(1).optional(),
								// Accepted and ignored: the type filter reads an index, so there is no scan budget.
								scanLimit: z.number().int().min(1).optional(),
								recursive: z.boolean().optional(),
								kind: z.enum(["file", "folder"]).optional(),
								extension: z.string().optional(),
								// Stored content types are at most 255 characters, so a longer value can never match.
								contentTypePrefixes: z.array(z.string().min(1).max(255)).min(1).max(8).optional(),
								// Name order of one folder's children. A recursive list reads in path order only.
								order: z.enum(["asc", "desc"]).optional(),
							})
							.strict();

						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = z.infer<typeof bodyValidator>;

						const handler = async (ctx: ActionCtx, request: Request) => {
							const auth = await public_api_authorize_request({
								ctx,
								request,
								requiredScope: "files:list" satisfies public_api_Scope,
								allowedKinds: ["user_api_key", "public_api_grant", "plugin_ui", "plugin_run"],
								route: path,
							});
							if (auth._nay) {
								return auth._nay;
							}
							const principal = auth._yay.principal;
							const pluginCallId = auth._yay.pluginCallId;

							// Authorizing consumed a plugin run's call slot, and a run that ends with a call still
							// open is failed as "Plugin left API calls unfinished". So every branch below settles
							// it, including the successful one. Every error body carries the same stable `errorCode`.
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

							const body = await server_request_json_parse_and_validate(request, bodyValidator);
							if (body._nay) {
								return {
									status: 400,
									body: await fail({ status: 400, message: body._nay.message, errorCode: "invalid_input" }),
								} as const;
							}

							const requestedPath = server_path_normalize(body._yay.path ?? "/");
							if (!public_api_is_path_inside_prefix(requestedPath, principal.pathPrefix)) {
								return {
									status: 403,
									body: await fail({ status: 403, message: "Permission denied", errorCode: "permission_denied" }),
								} as const;
							}

							const lowercaseExtension = normalize_extension(body._yay.extension);
							// Each value reads one index range, so only whole families and exact types work.
							const contentTypePrefixes = new Set<string>();
							for (const value of body._yay.contentTypePrefixes ?? []) {
								const match = files_parse_content_type_prefix(value);
								if (!match) {
									return {
										status: 400,
										body: await fail({
											status: 400,
											message:
												'contentTypePrefixes takes whole families like "image/" or exact types like "image/png".',
											errorCode: "invalid_input",
										}),
									} as const;
								}
								contentTypePrefixes.add(match.field === "contentTypeFamily" ? `${match.value}/` : match.value);
							}
							if (contentTypePrefixes.size > 0 && (!body._yay.recursive || lowercaseExtension)) {
								return {
									status: 400,
									body: await fail({
										status: 400,
										message: "contentTypePrefixes needs recursive: true and no extension.",
										errorCode: "invalid_input",
									}),
								} as const;
							}
							if (body._yay.order === "desc" && body._yay.recursive) {
								return {
									status: 400,
									body: await fail({
										status: 400,
										message: 'order: "desc" needs a list without recursive.',
										errorCode: "invalid_input",
									}),
								} as const;
							}
							const numItems = Math.min(body._yay.limit ?? FILES_LIST_MAX_ITEMS, FILES_LIST_MAX_ITEMS);
							let listed: Awaited<ReturnType<typeof files_saved_list_page>>;
							try {
								listed = await files_saved_list_page(ctx, {
									cursorScope: JSON.stringify([
										principal.principalKey,
										public_api_visibility_user_id(principal),
										principal.subject,
									]),
									agentSource: principal.kind === "public_api_grant" ? (principal.agentSource ?? undefined) : undefined,
									organizationId: principal.organizationId,
									workspaceId: principal.workspaceId,
									visibilityUserId: public_api_visibility_user_id(principal),
									subject: principal.subject,
									folderPath: requestedPath,
									numItems,
									cursor: body._yay.cursor ?? null,
									kind: body._yay.kind,
									lowercaseExtension,
									contentTypePrefixes: contentTypePrefixes.size > 0 ? [...contentTypePrefixes] : undefined,
									minDepth: 1,
									maxDepth: body._yay.recursive ? undefined : 1,
									// The order is part of the cursor scope, so a cursor works only with the order it was made for.
									// Pass "asc" as no order, so a cursor made without the field also works with "asc".
									order: body._yay.order === "desc" ? "desc" : undefined,
									// A folder list shows the children the caller cannot open as locked items.
									...(body._yay.recursive ? {} : { withLocked: true as const }),
								});
							} catch (error) {
								if (
									!(error instanceof ConvexError) ||
									!z.object({ paginationError: z.literal("InvalidCursor") }).safeParse(error.data).success
								)
									throw error;
								// A replaced folder, unreadable walk boundary or bad seal cannot safely continue.
								return {
									status: 400,
									body: await fail({
										status: 400,
										message: "This list cursor changed. Start a new page.",
										errorCode: "invalid_cursor",
									}),
								} as const;
							}
							if (listed._nay) {
								if (listed._nay.name === "listing_busy")
									return {
										status: 503,
										body: await fail({ status: 503, message: listed._nay.message, errorCode: "listing_busy" }),
									} as const;
								// A code grant that lost its source gets the same answer as on the success path below.
								if (principal.kind === "public_api_grant" && principal.agentSource !== null) {
									const current = await public_api_resolve_live_principal(ctx, {
										presented: auth._yay.presentedToken,
										now: Date.now(),
										requiredScope: "files:list",
									});
									if (current._nay)
										return { status: 404, body: { message: "File unavailable", errorCode: "not_found" } } as const;
								}
								// A readable file is 400, not 404: a 404 would tell an agent that the path is free.
								if (listed._nay.name === "not_a_folder") {
									return {
										status: 400,
										body: await fail({ status: 400, message: listed._nay.message, errorCode: "invalid_input" }),
									} as const;
								}
								if (listed._nay.name === "folder_locked") {
									return {
										status: 403,
										body: await fail({ status: 403, message: listed._nay.message, errorCode: "permission_denied" }),
									} as const;
								}
								return {
									status: 404,
									body: await fail({ status: 404, message: listed._nay.message, errorCode: "not_found" }),
								} as const;
							}
							const result = listed._yay;

							// Keep readiness separate so finalization patches do not invalidate the node-list cache entry.
							const pageAssetIds = result.page.flatMap((item) =>
								item.kind === "file" && item.assetId ? [item.assetId] : [],
							);
							const assetStates: r2_get_assets_ready_states_Result =
								pageAssetIds.length > 0
									? await ctx.runQuery(internal.r2.get_assets_ready_states, { assetIds: pageAssetIds })
									: {};

							const items = await Promise.all(
								result.page.map(async (item) => {
									const assetState = item.assetId ? assetStates[item.assetId] : undefined;
									// A file stays pending until its R2 object is confirmed. Files without an
									// asset doc have nothing pending, so they are ready. A locked item has no state.
									const status =
										item.kind === "file" && !item.locked
											? assetState && !assetState.ready
												? ("pending" as const)
												: ("ready" as const)
											: null;
									return {
										path: item.path,
										name: item.name,
										kind: item.kind,
										nodeId: item._id,
										// The folder that this row stands in. The caller can open it, also when the item is
										// locked, so its id tells nothing new.
										parentNodeId: item.parentId === files_ROOT_ID ? null : item.parentId,
										contentType: item.contentType ?? null,
										updatedAt: item.updatedAt,
										status,
										size: assetState ? assetState.size : null,
										contentVersion:
											status === "ready" && item.assetId
												? await public_api_get_content_version({ nodeId: item._id, assetId: item.assetId })
												: null,
										locked: item.locked,
										readOnly: item.locked ? null : item.readOnly,
										restricted: item.kind === "folder" && !item.locked ? item.isRestrictedScopeRoot : null,
									};
								}),
							);

							let callSettled = false;
							if (principal.kind === "plugin_run" && pluginCallId) {
								const checked: public_api_validate_and_finish_scheduled_file_read_Result = await ctx.runMutation(
									internal.public_api.validate_and_finish_scheduled_file_read,
									{
										runId: principal.runId,
										callId: pluginCallId,
										tokenHash: await crypto_sha256_hex(auth._yay.presentedToken),
										route: path,
										// A locked item is listed, not read, so the run needs no read check for it.
										nodes: result.page.flatMap((item) => (item.locked ? [] : [{ nodeId: item._id, path: item.path }])),
									},
								);
								if (checked._nay?.name === "locked")
									return {
										status: 403,
										body: await fail({ status: 403, message: checked._nay.message, errorCode: "permission_denied" }),
									} as const;
								if (checked._nay)
									return {
										status: 404,
										body: await fail({ status: 404, message: "File unavailable", errorCode: "not_found" }),
									} as const;
								callSettled = checked._yay;
							}
							if (!callSettled)
								await public_api_settle_plugin_call_best_effort(ctx, {
									callId: pluginCallId,
									status: "succeeded",
									responseStatus: 200,
								});
							// Check code grants after all awaited response work.
							if (principal.kind === "public_api_grant" && principal.agentSource !== null) {
								const current = await public_api_resolve_live_principal(ctx, {
									presented: auth._yay.presentedToken,
									now: Date.now(),
									requiredScope: "files:list",
								});
								if (current._nay)
									return { status: 404, body: { message: "File unavailable", errorCode: "not_found" } } as const;
							}
							console.info("Public API files listed", {
								principalKind: principal.kind,
								principalKey: principal.principalKey,
								count: result.page.length,
								isDone: result.isDone,
							});

							return {
								status: 200,
								body: {
									items,
									// End with `null`, like every other public paged route. The saved list answers an
									// empty cursor when it is done.
									cursor: result.isDone ? null : result.continueCursor,
									isDone: result.isDone,
								},
								headers: { "Cache-Control": "no-store" },
							} as const;
						};

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const result = await handler(ctx, request);
								return Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<typeof handler>;
						};
					})(),
				}))(),
			},
		}))(),
	};
}

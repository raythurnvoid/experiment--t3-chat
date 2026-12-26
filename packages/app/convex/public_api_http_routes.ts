// Keep route registration static. Load the heavy implementation only when its route runs.
import { public_api_http_action, type public_api_http_action_ResponseSpec } from "./public_api_http_action.ts";
import type { HttpRouter, RouteSpec } from "convex/server";
import type { api_schemas_Main_Path } from "../shared/api-schemas.ts";
import type {
	public_api_http_read_file_Body,
	public_api_http_search_files_Body,
	public_api_http_get_file_read_only_Body,
	public_api_http_set_file_read_only_Body,
	public_api_http_set_file_public_Body,
	public_api_http_write_file_Body,
	public_api_http_write_many_Body,
	public_api_http_edit_file_Body,
	public_api_http_append_file_Body,
	public_api_http_touch_files_Body,
	public_api_http_download_urls_Body,
	public_api_http_upload_stages_Body,
	public_api_http_upload_urls_Body,
	public_api_http_start_activity_Body,
} from "./public_api.ts";

export function public_api_http_routes(router: { route: HttpRouter["route"] }) {
	return {
		...((/* iife */ path = "/api/v1/files/read" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_read_file_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_read_file } = await import("./public_api.ts");
								const result = await public_api_http_read_file({ ctx, request, path });
								return result.status === 200 ? new Response(result.body, result) : Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<typeof import("./public_api.ts").public_api_http_read_file>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/files/search" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_search_files_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_search_files } = await import("./public_api.ts");
								const result = await public_api_http_search_files({ ctx, request, path });
								return Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_search_files
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/files/read-only/get" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_get_file_read_only_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_get_file_read_only } = await import("./public_api.ts");
								const result = await public_api_http_get_file_read_only({ ctx, request, path });
								return Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_get_file_read_only
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/files/read-only/set" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_set_file_read_only_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_set_file_read_only } = await import("./public_api.ts");
								const result = await public_api_http_set_file_read_only({ ctx, request, path });
								return Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_set_file_read_only
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/files/public/set" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_set_file_public_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_set_file_public } = await import("./public_api.ts");
								const result = await public_api_http_set_file_public({ ctx, request, path });
								return Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_set_file_public
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/files/write" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_write_file_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_write_file } = await import("./public_api.ts");
								const result = await public_api_http_write_file({ ctx, request, path });
								return Response.json(result.body, { ...result, headers: { "Cache-Control": "no-store" } });
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_write_file
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/files/edit" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_edit_file_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_change_file } = await import("./public_api.ts");
								const result = await public_api_http_change_file({ ctx, request, path });
								return Response.json(result.body, { ...result, headers: { "Cache-Control": "no-store" } });
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_change_file
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/files/append" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_append_file_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_change_file } = await import("./public_api.ts");
								const result = await public_api_http_change_file({ ctx, request, path });
								return Response.json(result.body, { ...result, headers: { "Cache-Control": "no-store" } });
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_change_file
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/files/write-many" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_write_many_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_write_many } = await import("./public_api.ts");
								const result = await public_api_http_write_many({ ctx, request, path });
								return Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_write_many
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/files/touch" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_touch_files_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_touch_files } = await import("./public_api.ts");
								const result = await public_api_http_touch_files({ ctx, request, path });
								return Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_touch_files
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/files/download-urls" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_download_urls_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_download_urls } = await import("./public_api.ts");
								const result = await public_api_http_download_urls({ ctx, request, path });
								return Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_download_urls
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/files/upload-urls" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_upload_urls_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_upload_urls } = await import("./public_api.ts");
								const result = await public_api_http_upload_urls({ ctx, request, path });
								return Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_upload_urls
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/files/upload-stages" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_upload_stages_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_upload_stages } = await import("./public_api.ts");
								const result = await public_api_http_upload_stages({ ctx, request, path });
								return Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_upload_stages
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/auth/verify" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						// The bearer token is the whole request. There is nothing else to send.
						type Body = never;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_verify_key } = await import("./public_api.ts");
								const result = await public_api_http_verify_key({ ctx, request, path });
								return Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_verify_key
							>;
						};
					})(),
				}))(),
			},
		}))(),
		...((/* iife */ path = "/api/v1/activities/start" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const satisfies RouteSpec["method"]) => ({
					[method]: ((/* iife */) => {
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = public_api_http_start_activity_Body;

						router.route({
							path,
							method,
							handler: public_api_http_action(async (ctx, request) => {
								const { public_api_http_start_activity } = await import("./public_api.ts");
								const result = await public_api_http_start_activity({ ctx, request, path });
								return Response.json(result.body, result);
							}),
						});

						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: public_api_http_action_ResponseSpec<
								typeof import("./public_api.ts").public_api_http_start_activity
							>;
						};
					})(),
				}))(),
			},
		}))(),
	};
}

# Convex — codebase-specific guidelines

These extend the base Convex guidance in [../SKILL.md](../SKILL.md) with patterns that are specific to this repository. Read this file before writing or modifying Convex code under `packages/app/convex/**`.

# Convex terminology in comments

Use **doc/docs** when referring to entries in Convex tables in code comments, tests, and project guidance. Avoid **row/rows** unless quoting a Convex API field name, a database-neutral external source, or an existing identifier that must not be renamed.

# Region organization

Follow the [uniformity region rules](../../codebase-uniformity/SKILL.md#regions) and their [Convex examples](../../codebase-uniformity/references/convex-backend.md#regions) when adding or reorganizing regions in a Convex module.

# Environment variables: module-level consts, never accessor functions

Read required env vars once at module level, into a plain const, and throw at module root when they are missing. Never wrap the read in a `get_x()` / `x()` accessor function — a module-root throw fails the deploy immediately, while a function defers the failure to the first request that happens to call it.

```ts
// Correct — deploy fails immediately if unset (users.ts, r2.ts, data_deletion.ts, plugins_runtime.ts).
if (!process.env.PLUGIN_RUNNER_URL) {
	throw new Error("PLUGIN_RUNNER_URL is not set in Convex env");
}
const PLUGIN_RUNNER_URL = process.env.PLUGIN_RUNNER_URL;

// Wrong — hides the missing var until some request calls it.
function runner_url() {
	if (!process.env.PLUGIN_RUNNER_URL) {
		throw new Error("PLUGIN_RUNNER_URL is not set in Convex env");
	}
	return process.env.PLUGIN_RUNNER_URL;
}
```

- Derivations of the value (normalizing a URL, `as` narrowing like `POLAR_SERVER`) happen once at module level too, on the const.
- No non-null assertions: guard with `if (!process.env.X) throw`, never `process.env.X!`.
- Tests provide these vars in `setup-env.test.ts` **before** modules load, so module-level reads are test-safe; add new required vars there.
- Exceptions: deliberately optional vars stay module-level consts without a throw (`GITHUB_TOKEN_IMPORT`) or feature-gate at call time with a user-facing "unavailable" error (`EXA_API_KEY`, `CODE_EXECUTION_RUNNER_URL` in server-ai-tools.ts) — do not convert those to module-root throws. Cross-runtime modules under `shared/` that also run in the browser cannot hard-read `process.env` at module root (see `is_convex_runtime` in shared-utils.ts). `NODE_ENV` checks are runtime checks, not config reads.

# HTTP routes typing pattern (this repo)

This codebase uses a “route builder” pattern for app-owned, exact-path HTTP endpoints that are part of the typed API in `api_schemas_Main`. The pattern keeps route registration and API types together.

Use the typed builder for app-owned exact-path contracts that belong in `api_schemas_Main`; the consumer does not need to import that type. Register dynamic `pathPrefix` routes directly with `router.route(...)`. Let vendor components use their own route-registration API unless the app needs a lazy request boundary; the Polar exception is documented in the billing skill.

For a typed exact-path endpoint, follow this structure:

- Define routes inside a `*_http_routes(router)` function that **returns an object** shaped like:
  - `{ [pathLiteral]: { [methodLiteral]: { pathParams, searchParams, headers, body, response } } }`
- Keep every endpoint as an explicit property in `api_schemas_Main`. The duplication is deliberate:
  IDE navigation from a schema use should land on the exact entry for that endpoint. Its property key
  and its indexed `ReturnType` path must match the actual registered route; never declare a
  schema-only alias for a route that does not exist.
- Use a **literal** `path` and **literal** `method` via small IIFEs + `as const` so TypeScript keeps them as exact strings.
- Treat the outer path IIFE as a group. Put every method IIFE for that path inside its computed
  `[path]` object, so adding `GET` and `POST` for one path does not repeat the path definition.
- Use **computed keys** (`[path]`, `[method]`) so the returned object is keyed by the exact path/method.
- For a cheap implementation, keep a local `handler` function that returns `{ status, body, headers? }`.
- For a heavy implementation, export the plain function from its heavy module. In the small route module, use a type-only `typeof import(...)` reference for the response schema and a literal dynamic import inside `httpAction(...)` for the runtime call.
- Keep every returned `status` literal narrow with `as const`; widening one status to `number`
  collapses the response schema into a numeric index signature.
- Register the real endpoint with `router.route({ path, method, handler: httpAction(...) })`. An `/api/v1` route uses `public_api_http_action(...)` (`convex/public_api_http_action.ts`) instead, so an error it does not catch answers the public 500 body. See "Error bodies" in `.agents/skills/public-api/SKILL.md`.
- For the type schema, return a typed object whose `response` is derived from the plain handler:
  - local: `response: api_schemas_BuildResponseSpecFromHandler<typeof handler>`
  - lazy: `response: api_schemas_BuildResponseSpecFromHandler<typeof import("./heavy.ts").handler>`
- Keep the response-spec helper's small, localized `@ts-expect-error` annotations. They document
  TypeScript's inability to prove the generic handler indexed accesses and are preferable here to
  more complicated conditional-type machinery at every route.
- Request types may remain explicit or be derived from the runtime validator (`z.infer<...>`, or the
  successful branch of a hand-rolled validator). Response bodies and headers must be inferred from
  the handler rather than restated manually.
- A TypeScript `Body`, `Headers`, or `SearchParams` alias is not runtime validation. Validate every
  request field the handler consumes before using it.

Why this is type-safe:

- Each explicit `api_schemas_Main` entry indexes `ReturnType<typeof *_http_routes>` at that same path,
  preserving direct IDE navigation while deriving the endpoint schema from the route definition.
- The `response` type is inferred from what the handler can return (status/body/headers), so changing the handler automatically updates the API types.

## Example (template)

```ts
export function example_http_routes(router: { route: HttpRouter["route"] }) {
	return {
		...((/* iife */ path = "/api/example" as const satisfies api_schemas_Main_Path) => ({
			[path]: {
				...((/* iife */ method = "POST" as const) => ({
					[method]: ((/* iife */) => {
						// 1) Define the request/response types in one place
						type SearchParams = never;
						type PathParams = never;
						type Headers = Record<string, string>;
						type Body = { message: string };

						// 2) Implement the actual handler (runtime behavior)
						const handler = async (_ctx: ActionCtx, _request: Request) => {
							return {
								status: 200,
								body: { ok: true as const },
							} as const;
						};

						// 3) Register the endpoint in Convex
						router.route({
							path,
							method,
							handler: httpAction(async (ctx, request) => {
								const result = await handler(ctx, request);
								return Response.json(result.body, result);
							}),
						});

						// 4) Return a type-only descriptor used by `api_schemas_Main`
						return {} as {
							pathParams: PathParams;
							searchParams: SearchParams;
							headers: Headers;
							body: Body;
							response: api_schemas_BuildResponseSpecFromHandler<typeof handler>;
						};
					})(),
				}))(),
			},
		}))(),
	};
}
```

# Vendor webhook payloads

Do not validate vendor webhook payloads with strict Convex object validators unless the app controls the exact payload contract. Vendors can add, remove, rename, or temporarily omit fields without coordinating with this codebase, and rejecting the entire webhook because our local validator is too strict is usually worse than ingesting the event and saving less data.

For vendor-owned webhooks:

- Accept the raw payload at the Convex boundary with a loose validator such as `v.any()`.
- Let signature verification and the vendor SDK identify the event; do not use a strict app-owned payload shape as an availability gate.
- Do not model every documented vendor field as optional in local TypeScript just because the Convex validator is loose. After the event is verified, use Zod or a small local assertion for the documented payload shape of the fields you use, and keep their real casing/nullability.
- Inside the handler, read only the fields the app needs, check those fields locally, and save whatever valid subset can be derived.
- If required fields for a specific local write are missing, skip that write or return `null` instead of failing the whole webhook delivery.
- Keep comments near the loose validator explaining that the webhook schema is vendor-owned and intentionally tolerant of payload changes.

# Testing Convex modules with Vitest

The base Convex skill covers the `convex-test` setup for regular Vitest files, including `import.meta.glob(...)` module maps. In this repo, also use the following pattern when adding in-source Vitest tests to a Convex module so private helpers can stay module-private.

Convex module analysis rejects runtime `import.meta`, but Convex's esbuild pass defines `process.env.NODE_ENV` as `"production"` while Vitest uses `"test"`. Keep the `NODE_ENV` check first so esbuild can erase the whole test block before Convex uploads and analyzes the function bundle, while Vitest still sees the standard in-source test syntax.

```ts
if (process.env.NODE_ENV === "test" && import.meta.vitest) {
	const { describe, test, expect, vi } = import.meta.vitest;

	describe("some_private_helper", () => {
		test("covers private helper behavior", () => {
			expect(some_private_helper()).toEqual("expected");
		});
	});
}
```

Rules for Convex in-source tests:

- Use the normal Vitest `import.meta.vitest` API inside the branch.
- Keep `process.env.NODE_ENV === "test"` as the first `&&` condition. Do not write `if (import.meta.vitest && ...)` in Convex modules because Convex analysis will still evaluate `import.meta`.
- Prefer in-source tests only for small module-private helpers where exporting the helper would damage the production module API.
- Keep broader behavior tests in regular `*.test.ts` files using `convex-test` and the module map guidance from the base Convex testing section.

# Errors as values (`Result`) in Convex handlers

This repository uses an errors-as-values pattern (`Result`) in many Convex helpers and handlers.

When a Convex function returns a Result-like payload, the `returns` validator must describe both branches:

- `_yay` success value
- `_nay` error object (usually `{ message }`, with `name` or validated `data` only when a consumer needs it)

Example:

```ts
export const create_file = mutation({
	args: { name: v.string() },
	returns: v_result({ _yay: v.object({ fileId: v.id("files") }) }),
	handler: async (ctx, args) => {
		const file = await do_create_file(ctx, args);
		if (file._nay) {
			return file;
		}
		return Result({ _yay: { fileId: file._yay } });
	},
});
```

When calling Result-returning helpers:

- Do not ignore the return value.
- Bubble `_nay` when possible.
- If bubbling is not possible at that boundary, at least log `_nay` with context.

## Convex logging format

Convex already tags backend logs with function/runtime context, so do not prefix Convex `console.log`, `console.warn`, or `console.error` messages with manual owner tags like `[OwnerSymbol.operation]` or `[r2.create_signed_download_url]`.

- Keep Convex log messages stable and concise.
- Put ids, errors, `_nay`, and other details in structured metadata objects.
- Do not include the module/function name in the message; Convex already supplies that context.
- Treat this as the Convex-specific exception to the app-wide log-prefix convention.

## Prefer `_nay` / `null` over `throw new Error` in Convex code

- In Convex actions and mutations, prefer `returns: v_result(...)` plus `Result({ _nay: ... })` for expected or recoverable failures instead of `throw new Error(...)`.
- In Convex queries, prefer `return null` for missing / unauthorized / not-found branches unless the API already uses `Result`.
- If a Convex query truly must throw a typed app-level error, use `convex_error(...)`, not `throw new Error(...)`.
- Reserve throws for cases where the handler truly needs exception semantics (for example rollback or an external boundary that cannot use `Result`), and prefer `convex_error(...)` over raw `Error` in Convex code.

## Standard validation and expected error messages

Use the same validation order and stable messages for new membership-scoped APIs and when touching old code. Keep messages concise and do not include resource names unless the product surface specifically needs that wording.

Default validation order:

- Resolve the current app user first.
- Resolve the membership or owning scope next.
- Normalize/load the requested resource.
- Compare resource `organizationId` and `workspaceId` against the membership doc.
- Run any permission checks.
- Perform DB writes only after these fallible checks pass.

Standard `_nay.message` values for Result-returning handlers:

- `"Unauthenticated"`: Convex auth has no usable current user, or the identity cannot resolve to a `users` doc.
- `"Unauthorized"`: the user is authenticated, but the supplied membership/scope is not valid for that user.
- `"Not found"`: the requested id is invalid, the requested doc is missing, or the requested doc is in Trash when active content is required.
- `"Permission denied"`: the user and resource are valid, but an explicit permission check failed.

Validate requested docs at the supported handler boundary that loads them. If a private helper only runs after that handler has already checked existence, scope, and kind, do not repeat those defensive checks inside the helper. Pass the already-validated fields the helper needs, such as `path` or `archiveOperationId`, and trust the caller contract.

Treat every public Convex function's args as untrusted, including calls from this app's frontend. Argument validators enforce the data shape, but the public boundary must also enforce the auth, tenancy, resource ownership, path, size, and format rules needed for stored data or downstream systems to stay correct. Do not duplicate cosmetic UI normalization unless backend correctness depends on it. Private helpers may trust the validated contract established by their owning public boundary.

If a validated requested resource points to missing server-owned data, treat that as a server bug instead of a user-facing not-found branch. Log the invariant failure with `console.error(errorMessage, errorData)` and then throw `should_never_happen(errorMessage, errorData)` with structured ids for missing linked docs such as file properties, asset docs, content docs, scheduled jobs, or other relationships that supported write paths must keep valid.

For missing fields that supported write paths must set, use the exact field path in the invariant message: `"fileNode.yjsLastSequenceId is not set"` or `"organization.defaultWorkspaceId is not set"`. Use `fileNode`, not `file`, when the doc is from `files_nodes`.

When the field is set but points to a missing or mismatched linked doc, say that the field points to the broken link, for example `"fileNode.assetId points to a missing files_r2_assets doc"`.

Use the same message variable for the explicit log and the thrown error so future logging integrations can hook `console.error` without losing the exact thrown invariant message:

```ts
const errorMessage = "fileNode.yjsLastSequenceId is not set";
const errorData = {
	fileNodeId: fileNode._id,
	yjsLastSequenceId: fileNode.yjsLastSequenceId,
};
console.error(errorMessage, errorData);
throw should_never_happen(errorMessage, errorData);
```

Keep the `console.error` data structured instead of embedding ids in the message. Passing the same `errorData` again to `should_never_happen(...)` is acceptable; the explicit log is the standard integration point for Sentry or other logging products, while the thrown error preserves the Convex failure path.

When a missing organization/default workspace is discovered while setting up authorization from an existing membership doc, log structured context and return `"Unauthorized"`. This keeps the authorization boundary generic for callers while still surfacing the impossible state in Convex logs.

Use domain-specific expected messages only when the caller or UI needs that exact distinction, for example rate-limit messages or user-facing business-rule messages.

Boundary-specific return style:

- Public queries for authenticated UI screens should usually `throw convex_error({ message: "Unauthenticated" })` when there is no current user, then return `null`, `[]`, or `false` for missing membership, missing resource, or denied access according to the query return shape.
- Mutations and actions with recoverable failures should return `Result({ _nay: { message: ... } })`.
- Internal queries may return `Result({ _nay: ... })` when they are serving an action/mutation that needs to preserve expected failure details across the Convex runtime boundary.
- Internal queries should log with `console.error(errorMessage, errorData)` and throw `should_never_happen(errorMessage, errorData)` for impossible linked-doc corruption after the expected auth/resource checks succeed.

## Cut text with `text_head`

Convex strings must be valid Unicode. An emoji takes two UTF-16 code units, so a fixed `.slice(0, N)` can keep only its first half, and Convex then refuses the whole write or result. Cut user, model, plugin or command text by length with `text_head` from `packages/app/shared/shared-utils.ts`. A cut that starts in the middle of a text must also skip the second half of a pair (see `search_content_snippet` in `packages/app/shared/files-search-query.ts`).

## Membership-scoped Convex handlers

When a Convex handler is scoped by a membership doc (for example `membershipId: v.id("organizations_workspaces_users")`), keep the validation flow and error contract consistent:

- Put `membershipId` first in `args` and first in call-site object literals.
- For mutation handlers that can fail recoverably, use `returns: v_result(...)` and return `Result(...)` instead of throwing.
- For query handlers, prefer `null` on missing access/resource unless the API explicitly uses `Result`.
- Resolve the current user and membership before loading the requested resource. Independent reads may start concurrently, but validate the current user before treating the membership as authorized.
- If `membership` is missing, return `_nay.message = "Unauthorized"` (or `null` for nullable queries).
- If the membership exists but its organization/default workspace data is missing during authorization setup, log structured ids and return `_nay.message = "Unauthorized"` unless the function boundary is already using exception semantics.
- After membership succeeds, normalize/load the requested resource.
- If the requested thread/message/resource id is invalid or the doc does not exist, return `_nay.message = "Not found"` (or `null` for nullable queries).
- After loading the resource, compare `organizationId` and `workspaceId` directly against the membership doc. Do not use a helper for these thread-scoped checks.
- If the resource exists but belongs to a different organization/workspace scope than the membership doc, return `_nay.message = "Unauthorized"`.
- After the requested resource is validated, log and throw `should_never_happen(errorMessage, errorData)` when a stored linked id points to missing data. Do not collapse broken internal relationships into `"Not found"`.
- Keep DB writes after these fallible checks so `_nay` returns do not leave partial writes behind.

Small style rule for these handlers:

- Prefer inlining small repeated `Result({ _nay: ... })` returns and small `ctx.runMutation(..., { messages: [...] })` payloads instead of adding tiny local helper functions/variables only to avoid repetition.

## Public actions own their auth and any applicable rate limit

Public actions resolve the current user and apply any rate limit at the public boundary instead of delegating those decisions to an internal mutation:

- Resolve the user in the action with `server_convex_get_user_fallback_to_anonymous(ctx)`; it accepts an `ActionCtx`.
- Require `kind === "signed_in"` only for signed-in-only product features. File and other anonymous-capable flows may accept an authenticated anonymous user.
- When the endpoint has a rate limit, call `rate_limiter_limit_by_key(ctx, { name, key: userAuth.id })` directly from the action. It accepts `MutationCtx | ActionCtx`.
- Pass the resolved `userId` into internal queries/mutations as an explicit arg and keep those internal functions pure lookups/writes. Live examples: `billing.generate_checkout_link`, and `plugins.publish_version` calling `plugins.get_owned_publisher_repository`.

Do not bundle auth + rate limiting + a db read into one internal mutation just so the action makes a single call; that turns a read-only lookup into a mutation and buries the auth boundary.

## Module-private naming

Do not namespace module-private helpers, types, or constants with the module/file prefix.

- Use prefixes for exported symbols so import sites can see where a symbol comes from.
- Keep non-exported functions like `authorize_file_download`, not `r2_authorize_file_download`.
- Keep non-exported types and constants unprefixed too, unless a very local ambiguity makes the shorter name misleading.
- Non-exported module-level constants are UPPER_SNAKE (`REVIEW_MODEL_ID`, `MAX_DOCUMENT_SLOTS`, `UPLOAD_COMPLETED_EVENT_TYPE`) and live in the top-of-file constants block, not next to their first user.
- Guard model-id constants with the existing union type: `const REVIEW_MODEL_ID = "gpt-5.4-mini" as const satisfies ai_chat_ModelId;`. The constant's type becomes the literal, so a variable reassigned across different model ids needs a wider annotation (`let modelId: string = ...`).
- Do not export a symbol that has no consumer outside its module. Documented exception: mutable spy-seam objects that tests must stub in place (for example `plugins_ai_review`) — module-internal calls dereference the same object, so the seam cannot work unexported.
- This rule is about module/file prefixes, not meaningful boundary prefixes. If the surrounding file already uses a boundary prefix for a specific kind of helper, follow it. For example, in `files_nodes.ts`, private helpers that fetch or query Convex docs use `db_`, while pure helpers stay unprefixed.

## Inline Convex validators by default

When defining Convex `args`, `returns`, or small derived payload validators, keep the validator expression inline at the registration site.

- Do not store validators in separate local variables just to shorten the function registration.
- Start with an inline validator and only move it into a separate symbol when there is a very strong reason, such as the user explicitly asking for a reusable validator or an existing production reuse point that genuinely needs the same validator.
- Prefer the smallest local shape directly inside `args` / `returns`, even for nested `v.object(...)`, `v.array(...)`, `v.union(...)`, and `v.record(...)` payloads.

## Concurrent `Result_all` flatten

Use `Result_all` after concurrent tasks return expected failures as fulfilled `Result` values. An `_nay` value does not end `Promise.all` early or cancel other tasks. If a task rejects unexpectedly, `Promise.all` rejects early, but the other started tasks keep running.

```ts
const results = Result_all(
	await Promise.all(
		items.map(async (item) => {
			const value = await doStep(item);
			if (value === null) {
				return Result({ _nay: { message: "Step failed" } });
			}

			return Result({ _yay: value });
		}),
	),
);

if (results._nay) {
	return results;
}

const values = results._yay;
```

Use this pattern when:

- you want all tasks to run fully;
- you still want one flat `Result` at the end.

Outside a `Result`/`null` contract, do not expose `_nay.message` as a thrown message by default. A narrow adapter may use `throw new Error(result._nay.message, { cause: result._nay })` only when the producer documents that message as API-safe or user-facing and the receiving interface intentionally uses `Error.message` as its public contract. Never throw the message string itself. Otherwise, use a stable operation message and preserve `_nay` as structured context. In Convex code, prefer `convex_error(...)`:

```ts
if (result._nay) {
	throw convex_error({
		message: "Failed to create file",
		cause: result._nay,
	});
}
```

## Warning about early returns after DB writes

This applies to any mutation flow, not only errors-as-values:

- Any normal return (including `_nay`, `null`, `{ error: ... }`, etc.) does **not** rollback prior writes in that mutation.
- Keep validation/fallible non-DB work first, and group DB writes at the end.
- Avoid early returns between related DB writes unless partial writes are explicitly intended.
- If a failure branch must roll back prior writes, throw. Prefer arranging all fallible work before writes; use `Result` or `null` only when no related prior writes need rollback. Prefer `convex_error(...)` over raw `Error` in Convex code.
- Exception: explicit cleanup markers in `finally` can be intentional side effects; document this clearly.

## Actions that upload before a final mutation

File writes in `files_nodes_content.ts` are the reference for this split:

- The action reads and checks the file, builds the content, and uploads to fresh asset keys. It must not overwrite a published R2 object before the final mutation can check whether the file changed.
- The final mutation checks the current access, lock, and the values that make the action's result valid before publishing. Use the smallest check that covers the real race: the Yjs sequence doc id identifies the lineage; its counter catches intervening edits. Materialization also checks the previous snapshot asset id, because two runs can publish at the same counter. Do not add duplicate snapshot-doc or generation checks when the sequence doc id already identifies them.
- Preserve the door's write policy. Non-collaborative member saves intentionally use last write wins; enabling collaboration checks the old content asset because it builds a document from that text. Do not add a base-asset check to every write.
- Handle returned `_nay` values as well as thrown failures. After a final refusal, hand all unused uploads to the existing deletion ledger. A refusal mutation can record cleanup before returning; these cleanup writes intentionally commit. Keep temporary assets and trusted stages expiry-swept so a crashed action still has a cleanup path.
- When uploads run together, wait for all started uploads to finish before immediate cleanup. A rejected `Promise.all` does not cancel the other uploads; use `Promise.allSettled` on those promises before deleting keys that another upload can still write.
- Publish related node, asset, snapshot, and chunk changes in one mutation. If a later chunk write fails, throw so those writes roll back. Schedule large update-log cleanup in bounded batches after that commit.
- R2 deletion jobs try DELETE immediately. A `putMayArriveUntil` deadline keeps the job after an early successful delete, so the hourly recovery can delete again after a possible late upload. This is separate from materialization keeping an old Yjs object for 15 minutes before cleanup, for readers that already loaded its header.

## Type-safe `convex_error` pattern (this repo)

Add `_errors` metadata only when a real client catches a thrown `ConvexError` and needs to narrow its message. Result-returning APIs already expose their error contract in `returns`, so do not add `_errors` to them. Keep the validator inline with the owning registration.

Server side (in the mutation file):

```ts
export const update_example = mutation({
	args: {
		value: v.string(),
		_errors: v.optional(v.object({ message: v.literal("Example update failed") })),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		throw convex_error({
			message: "Example update failed" satisfies NonNullable<(typeof args)["_errors"]>["message"],
		});
	},
});
```

Client side:

- Import `app_convex_Error` from `@/lib/app-convex-client.ts`.
- Narrow caught errors with `instanceof ConvexError`.
- Compare against a typed literal using `satisfies app_convex_Error<typeof app_convex_api.module.fn>["message"]`.

# Query and document patterns

Convex counts each regular, search, or vector index as another full copy of each doc for storage
billing. Include that cost when adding an index. When readers already have an ID, keep large text
in a separate table with no app indexes. Keep draft-only and rare-state indexes off tables that hold
all saved docs. The [Markdown storage budget test](../../../../packages/app/convex/files_storage_budget.test.ts)
measures the cost of the schema against a fixed set of files.

## TypeScript circular inference around generated function refs

When a Convex module reports TS7023/TS7024/TS7022 after adding or changing `ctx.runQuery`,
`ctx.runMutation`, command factories, action builders, or other callback-heavy code, fix the
smallest local inference knot first.

Use this order:

1. Read the first errors in the owning module. Treat later implicit-`any` errors in tests,
   components, or downstream callers as cascade noise until the first module-level errors are gone.
2. Keep existing Convex call style: call direct generated refs such as `internal.files_nodes.get_by_path`.
   Do not add new `FunctionReference` aliases, grouped ref objects, or module-specific ref exports unless
   the surrounding code already uses that pattern.
3. If TypeScript names a local value in TS7022, annotate that value directly. Prefer existing result
   types for shared query results and simple concrete types for local collections. A local annotation is
   enough; do not also cast the awaited expression unless the value is inline or otherwise has no local
   annotation to carry the type:

```ts
const entry: files_nodes_get_by_path_Result =
	appFileNodePath === "/"
		? null
		: await ctx.runQuery(internal.files_nodes.get_by_path, {
				organizationId,
				workspaceId,
				path: appFileNodePath,
			});

const lines: string[] = condition ? [path] : ["0 matches."];
```

4. Re-run the focused lint/type check after grounding those locals. Many TS7023/TS7024 errors on the
   enclosing function disappear once the shared query result, ternary array, accumulator, or promise
   result that TypeScript named is explicitly grounded.
5. Use a broader function return annotation only after local annotations fail, and explain why the
   boundary is needed. Prefer local annotations over annotating command factory returns or callback
   parameters.

## Narrowing is lost inside index and filter closures

`withIndex`, `withSearchIndex`, and `.filter()` take a callback, and TypeScript throws away the narrowing of a property read when that read happens inside a callback. It keeps narrowing for a `const` local. So a guard above the query does not help the value you pass to `q.eq(...)`:

```ts
if (args.principal.role === null) {
	return;
}

// Error: `args.principal.role` is `string | null` again inside the callback.
.withIndex("by_role", (q) => q.eq("role", args.principal.role))

// Works: the local keeps the narrowed type.
const role = args.principal.role;
.withIndex("by_role", (q) => q.eq("role", role))
```

Assign the narrowed value to a local before the query. Do not widen the validator or add a non-null assertion to silence it.

## Derived `_Result` types for `internal.*` call casts

When a Convex function calls another function in the same module (or across a module import cycle) via `ctx.runQuery` / `ctx.runMutation` / `ctx.runAction`, the generated types collapse and the result needs a cast. Never write the result shape inline (`as { _yay?: ...; _nay?: { message: string } }`) — inline shapes silently go stale when the callee's return changes. Derive the type from the callee instead, placed right below the callee's definition:

```ts
type upsert_plugin_Result =
	typeof upsert_plugin extends RegisteredMutation<infer _Visibility, infer _Args, infer ReturnValue>
		? Awaited<ReturnValue>
		: never;
```

- Use `RegisteredQuery` / `RegisteredAction` for queries and actions; import them as types from `"convex/server"`.
- Keep the type non-exported when the cast site is in the same module. For cross-module casts, export it with the module prefix (`files_nodes_create_file_node_internal_Result`, `r2_get_data_for_public_download_url_Result`) and import it type-only — type imports do not create runtime cycles.
- Derive related payload types by indexing instead of redefining them, for example `NonNullable<get_owned_publisher_repository_Result["_yay"]>` for a validated-scope parameter.
- The derived union preserves `_yay`/`_nay` narrowing. After converting a cast, delete the dead code the inline shape was hiding: `|| !x._yay` halves, `?? "fallback message"` branches, and `x._yay ?? null` when `_yay` already includes `null`.
- If the compiler then reports `_nay` as `never`, the callee cannot fail — delete the error handling, and if nothing reads the result, drop the cast and the result variable entirely.

## Derive whole-doc mutation `args` from the schema

When an internal mutation writes or upserts essentially a whole table doc, do not re-define the field validators inline — inline shapes drift from the schema. Reference each field from the schema with `doc(app_convex_schema, "table_name").fields.<field>`, listing exactly the fields the caller provides. Do not use `omit(...)`/`pick(...)` on validator fields — the explicit per-field list is preferred:

```ts
import { doc } from "convex-helpers/validators";

export const upsert_version_review = internalMutation({
	args: {
		createdBy: doc(app_convex_schema, "plugins_version_reviews").fields.createdBy,
		artifactHash: doc(app_convex_schema, "plugins_version_reviews").fields.artifactHash,
		// ... every field except the ones the handler derives itself
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const review = { ...args, createdAt: Date.now() };
		// index lookup, then patch-or-insert `review`
	},
});
```

- Leave out only what the handler derives itself: timestamps, literal storage ids, and fields initialized by the handler (`sourceStatus` bookkeeping on insert).
- Nested object fields work the same way: `doc(app_convex_schema, "plugins_publisher_repositories").fields.lastPublishAttempt.fields.status`.
- Spread `{ ...args }` into the insert/patch so a new schema field surfaces as a validation error instead of being silently dropped.
- Name patch-or-insert mutations `upsert_*` (`upsert_plugin`, `upsert_version_review`).

## Prefer `doc(app_convex_schema, "...")` for DB document shapes

When a Convex function returns documents fetched from `ctx.db` (or objects that embed full documents), **avoid re-defining the whole schema with `v.object({...})`**.

- **Use the schema-backed doc validator**:

  - Import the schema: `import app_convex_schema from "./schema.ts";`
  - Import the helper: `import { doc } from "convex-helpers/validators";`
  - Then use: `returns: doc(app_convex_schema, "table_name")`

- **Use id validators for document ids**:

  - Prefer `v.id("table_name")` over `v.string()` for `_id`-like fields you control.
  - If you receive ids as strings (e.g. from URL params), normalize first:
    - `const id = ctx.db.normalizeId("table_name", args.idString);`
    - Return `null` (or drop the item) if normalization fails, instead of widening validators back to `v.string()`.

- **Records keyed by ids**:
  - Prefer `v.record(v.id("users"), doc(app_convex_schema, "users_anagraphics"))` (and the matching TS type `Record<Id<"users">, Doc<"users_anagraphics">>`).

Use `v.object({...})` only when you intentionally return a **subset** or a **derived shape** that is not the full document. For subset fields, reference the schema per field with `doc(app_convex_schema, "table_name").fields.<field>` — do not use `pick(...)` for validators or handler payloads.

## Performance: fetching many related documents

When the user requests code that needs to fetch _many_ related documents (e.g. per item in a list), you must **avoid `await ctx.db...` inside a `for` loop**. Sequential awaits can be much slower.

This guidance is for server-side code that is already processing a server-owned list inside one query, mutation, or action. Do not use it as a reason to create public batch/list APIs when the client already has stable document ids; in that case, prefer reusable single-id queries so the Convex client cache can share and invalidate each document-shaped result independently.

When weighing a big aggregate query against granular queries, count consumers across the whole system, not only frontend components. Client subscriptions with the same query and arguments share cached results. Do not assume separate `ctx.runQuery` calls from actions share that client cache unless current primary documentation or a focused measurement proves it. A granular query with one consumer may still cost an extra auth-gate derivation and loading state.

✅ Prefer concurrent fetches with `Promise.all`:

```ts
const results = await Promise.all(
	items.map(async (item) => {
		const doc = await ctx.db
			.query("someTable")
			.withIndex("by_foreign_key", (q) => q.eq("foreignKey", item.foreignKey))
			.first();

		if (!doc) return null;
		return { item, doc };
	}),
);

const joined = results.filter((r): r is NonNullable<typeof r> => r !== null);
```

✅ Prefer “batch then join” when there are duplicates / large lists:

- Query the related table using an index to fetch all needed docs (or a superset).
- Build a `Map`/`Record` keyed by the join key.
- Map your original list to the joined result using that in-memory map.

This reduces repeated queries for the same key and keeps read patterns predictable.

## Performance: keep the root HTTP import graph small

`convex/http.ts` runs before Convex can dispatch an app HTTP route. Keep its static import graph small.

- Statically import small `*_http_routes.ts` registration modules from `http.ts`. Keep heavy value imports out of those modules; type-only imports are safe.
- Put one literal dynamic import inside each registered route when its implementation is heavy. This does not make that request itself faster. It stops unrelated requests from evaluating the heavy module.
- Call registered queries, mutations, and actions through generated `internal` refs. Convex already loads those implementations separately, so they do not need this HTTP import pattern.
- Several `httpRouter()` objects in the same root module do not isolate static imports. Moving code to another file also does not help when the root still imports it statically.
- Keep the typed `*_http_routes` builder as the schema source. Call the exported plain implementation after the dynamic import. Do not add a route map, a custom dispatcher, or use Convex function internals such as `_handler`.
- Update `convex/http.test.ts` when routes change. It pins the complete root route inventory, including CORS `OPTIONS` routes.

## Performance: keep hot function modules' import graphs small

On a cold call, Convex loads the module of the called function and every file that module imports, statically and transitively. Unused imports count too: the bundle splits shared code into chunks by file, so tree shaking does not remove a file that another module uses. Actions pay it more often, because `experimental_reuseContext` does not apply to them. Measured on the dev deployment: about 40ms per MB of bundle. A 5 MB module adds about 200ms to each cold call. A/B on 2026-10-18, with `import "./files_nodes.ts"` added to `files_yjs_load.ts` (2.1 MB to 5.3 MB): the snapshot action went from about 73ms to about 110ms (median), and a cold `get_file_last_yjs_sequence` from 83ms to 197ms of user time.

- Put reads that a user waits on often, such as the queries and the snapshot action of a file open, in a small module next to their owner. Examples: `files_yjs_load.ts`, `files_node_asset.ts`, `files_transfer_status.ts`. Keep edits, uploads and content work in the big owner module.
- Name a split module by its topic, such as `files_yjs_load.ts` (load a file's live document). Do not name it by a technical layer such as `_queries`. A layer name does not tell the reader what the module is for, and it invites unrelated reads to pile up there.
- Do not import heavy code into shared files that most modules import (`schema.ts`, `functions.ts`, `server/server-utils.ts`, `shared/users.ts`, `shared/channels.ts`). The heavy parts today are the Markdown editor code in `shared/files-tiptap.ts` (linkedom, yjs, tiptap, prosemirror: about 2 MB) and the AWS S3 client in `r2_client.ts`.
- Creation calls use `files_nodes_create_preflight` for the early check and `files_nodes_create` for the final atomic file write. The public file and folder doors stay in their owner modules. Keep shared path and publication helpers in `files_nodes_create_db`, metadata writers in `files_metadata_db`, and asset docs/cleanup handoff in `r2_assets`. These DB helpers must not import the R2 object client or broad content/transfer handlers. Only the final file transaction needs Markdown chunking. `scripts/convex-create-path-imports.test.ts` checks these boundaries; full Convex bundles and matched native runs measure their size and timing.
- The share dialog doors use the same kind of split. `files_sharing.ts` holds the member sharing doors. `files_share_links.ts` holds the public link doors, `set_node_share_link` included, because turning a link on needs the public page builder. The database writes behind sharing (restricted root, Add people root, public flag) live in `files_sharing_db`. The scope job start and its node write live in `files_subtree_ops_rebuild`, the walk helpers in `files_subtree_ops_db`, and the link live checks in `server/files-share-links.ts`. These must not import `files_nodes.ts`, `files_share_links.ts`, `files_subtree_ops.ts`, `files_archive_runs.ts`, `files_metadata.ts`, `files_transfer.ts`, the R2 SDK or the Markdown editor code. On 2026-10-26 this cut the full Convex bundle of `files_sharing.ts` from 4.84 MB to 1.13 MB. `scripts/convex-sharing-path-imports.test.ts` checks these boundaries.
- When a module on a hot read path only needs a plain signed R2 read URL, import `r2_get_url.ts`, not `r2_client.ts`. It signs with hand-written SigV4 over `crypto.subtle` and does not load the AWS SDK (about 750 KB). A/B on 2026-10-18 for the snapshot action in `files_yjs_load.ts`: median from 61ms to 51ms, fastest tenth from 56ms to 36ms. Its header explains the choice and its limits. Everything else, including read URLs that pin the served type or file name, stays on `r2_client.ts`.
- A no-op control can understate an import's cost. On 2026-10-18 a no-op mutation with zod and one small schema cost only about 6ms more per cold load. But removing zod and the modules that pulled it in from the file open path made its bundle 2.5 MB to 1.6 MB, and the snapshot action went from a median of 58ms to 27ms (fastest tenth 46ms to 25ms, 32 calls each). Real modules build many schemas at load time. Measure the real function before and after, not only a control.
- Keep zod off the file open path: `files_yjs_load.ts` and everything it imports, including `schema.ts` and `functions.ts`. Those modules check JSON with a Convex validator and `validate` from `convex-helpers/validators`. `validate` rejects unknown fields, while zod drops them, so a cursor must hold only the validated fields. Check number ranges (integer, at least 0, at most N items) by hand after `validate`. `scripts/convex-open-path-imports.test.ts` fails when zod comes back and names the file that imports it.
- When `schema.ts` needs a list from a module that imports zod, move the list to a leaf file with no imports and import it from there in every caller. Examples: `shared/ai-chat-ids.ts` and `shared/plugins-capabilities.ts`. Big modules such as `files_nodes.ts` still load zod through packages like the Polar SDK. Leave those alone.
- Import a package by its narrow subpath when its root re-exports the whole library. For example, use `jose/jwt/decode`, not `jose`.
- Keep the queries that a page runs when it opens in modules that `scripts/convex-browser-query-imports.test.ts` checks. After a restart or deploy, the first call loads its whole module graph, and that load counts against the function's time limit.
- The self-hosted backend allows 2 s per query or mutation, the cloud 1 s (`DATABASE_UDF_USER_TIMEOUT_SECONDS` in `convex-self-hosted/docker-compose.yml`). The extra second is only for the first call after a restart or deploy, which loads the module code on a busy PC. On 2026-12-03 such first calls took up to 1.01 s. So the cold load does not excuse a function that takes more than 1 s when warm: check its warm time in the logs. The runbook explains how: [convex-self-hosted/README.md](../../../../packages/app/convex-self-hosted/README.md).
- To check a change, bundle `convex/` with Convex's own esbuild settings (`innerEsbuild` from `convex/dist/cjs/bundler/debugBundle.js`) and sum the bytes of each entry's output plus every chunk it imports. Building one module alone gives a smaller, wrong number. Build every entry together.

## Performance: prefer `ctx.db.get` over `ctx.db.query` when you have ids

When the user requests fetching documents by id, you should prefer `ctx.db.get(...)` because it is an **\(O(1)\)** lookup by primary key.

This is especially useful for “follow the reference” patterns where a parent document stores the id of a related document. For example:

```ts
const user = await ctx.db.get("users", userId);
if (!user?.anagraphic) return null;

const anagraphic = await ctx.db.get("users_anagraphics", user.anagraphic);
if (!anagraphic) return null;
```

If your code always resolves the relationship via stored ids (rather than querying by a foreign key), you often do **not** need a secondary index for that relationship.

When the caller already has the stored related-document id, use `ctx.db.get`. When the caller only has a foreign key and would need to load a parent document solely to discover the related-document id, prefer a specific single-doc index lookup on that foreign key instead. One indexed read is usually better than loading the parent just to do a second primary-key read.

## Performance: avoid `collect().find(...)` for single-doc lookups

Treat `.collect()` as a heavy read because it materializes the full result set in memory.

- Do not replace a single-doc index lookup with `collect().find(...)` when the schema can answer the question directly.
- Prefer adding or using a more specific index, then finish with `first()`.
- Avoid `unique()` on normal read paths because it throws when duplicate docs exist. Use it only when throwing on duplicates is the behavior you explicitly want.
- A predicate missing from an index is a query-design gap. `collect` + JS filtering and `.filter(...).first()` can both walk the whole range. Use them only under a bounded-set or background-work exception from the root rules.
- For "newest doc matching a predicate", put the predicate in the index range before `.order("desc").first()`. Neither `.take(N)` + JS `.find(...)` nor `.filter(...).first()` supplies that index.
- Use `.collect()` only for a set allowed by the root rules, and name its bound or background-work purpose. Do not add an arbitrary `.take(100)` as a stand-in cap for "all of them".

## Performance: prefix scans via index ranges

Do not use `prefix + "\uffff"` as a general upper bound for a string-prefix scan. `\uffff` is only the largest Basic Multilingual Plane code point. Valid strings can contain supplementary Unicode characters that sort above it, so that bound can silently omit matching docs.

Use `string_prefix_upper_bound` from `packages/app/server/server-utils.ts` for valid Unicode strings in Convex's UTF-8 order. It skips surrogates and carries past trailing U+10FFFF characters. A `null` result means no upper bound: keep the lower bound and omit `.lt()`. Tests in `server/server-utils.test.ts` cover every Unicode scalar, carry cases, long strings, and prefix membership against `compareValues`. A private helper for a validated restricted prefix alphabet, such as `plugins_data.key_prefix_upper_bound`, can keep its simpler rule.

Cover the full allowed alphabet in tests before adding or changing a shared prefix rule.

For file-tree scans, use `path_tree_prefix_upper_bound` from `packages/app/server/server-utils.ts`. Both prefix helpers have only backend callers, so they belong in `server/`. The tree prefix must already end in `/`; the helper does not normalize paths. Query the materialized `files_nodes.treePath` key: files and root store their canonical path, and non-root folders store `path + "/"`. The helper replaces the final slash with `0`: `treePath >= "/docs/" && treePath < "/docs0"`. This includes the `/docs` folder and all Unicode descendants while excluding sibling prefixes such as `/docs-archive`. Root `/` has upper bound `0`. File-only text chunks store raw file paths, so their scoped search uses the same slash-ending prefix and bound.

This only works on regular indexes. Search indexes (`withSearchIndex`) accept exactly one `.search()` plus `.eq()` on `filterFields` — equality only, no `gte`/`lt` — so a prefix constraint on a full-text query cannot ride the search index. A post-index `.filter()` would scan the search matches. For a new user-facing read, redesign the indexed scope or narrow the feature; do not use that scan as a fallback.

Keep both emoji and U+FFFF suffix cases in query regression tests. In `convex-test` 0.0.53, index ranges use UTF-8 `compareValues`, but `.filter()` comparisons use JavaScript's UTF-16 order. That can hide an emoji failure seen in Convex. U+FFFF suffix cases expose the old bound in both orders. Do not change production behavior to match the test mock.

## Scans: when a read may drop rows

The root rules allow one narrow exception for `find --content-type`: indexed MIME/path candidates may fail current pending or access checks. Keep native cursors and all unfinished work, including empty pages. Never use this exception to scan saved files for an unindexed MIME or folder predicate. See the owning pending spec for its ordered merge and readiness contract.

Follow "Reads must scale: no scans" in the root `AGENTS.md`. A user-facing read must be one or more index ranges where every row read is a row returned. The tools in the next section (`.filter()`, JS post-filters, `filterWith`, `maximumRowsRead`) are for ranges that a write-time limit already keeps small, or for background jobs. They are not a way to serve a filter or sort that has no index.

Check a design against these questions before you build it:

- Which index serves each filter and each sort order? A sort needs an index whose fields after the equality prefix are the sort fields.
- Does the design copy shared rows per user, or hide that growth in references and counts? Follow the root rules for shared facts, real user state, and the total storage and update cost.
- Can pending hides or access checks remove most fetched candidates? A small page does not bound the total scan. Keep the access checks and fix the index design.
- A table can hold 32 indexes, and an index 16 fields. A filter or sort the user can combine freely cannot get one index per combination. Cut the scope, or use a search engine.
- Where do drafts come from? Saved rows from an index plus drafts read some other way give wrong order or missing rows. A file the user moved in a draft keeps its old saved path in the index. So the agent's metadata search (`files_pending_overlay_list` in `server/files-pending-overlay.ts`, metadata mode) reads a folder range only with one more saved stream per folder the user's drafts moved in, and merges it with the user's place stream.
- Does the search index fit? `withSearchIndex` matches whole words and word starts, orders by relevance, and returns at most 1,024 results. It cannot serve "contains", a sort, or a range.

Some older reads still scan: `files_visible` time order and its subtree filters. Do not copy them as patterns. The search box no longer loads every node into the browser: it pages `files_nodes.search_saved`, one index range or one text search per call. Its custom-field search runs the walk in an action (`files_nodes.search_saved_metadata`), because a walk merges many streams and only `.paginate()` may build a page inside a query. The folder table reads one index range per stream: a filter picks the index, and the index fixes the order, so the table has one sort and no "contains" or metadata `missing` filter.

## Pagination: `.filter()` semantics, short pages, and empty pages

`.filter()` is never index-backed: the query scans every doc the index range yields and drops non-matches one by one, exactly like filtering in JS afterwards. What differs is the pagination accounting (verified live against a dev deployment):

- **`.filter()` before `.paginate()`**: `numItems` counts docs that _pass_ the filter. For regular queries, the scan continues past non-matching docs until the page fills, the range ends, or an enforced `maximumRowsRead` / `maximumBytesRead` budget runs out. At that budget, a page can be short or empty with `isDone: false` and `pageStatus: "SplitRequired"`. Those pagination budget options are not enforced for search queries in the installed Convex version, so do not use them to predict `withSearchIndex(...)` page behavior.
- **JS post-filter after `.paginate()`**: paginate reads exactly `numItems` docs, then survivors are dropped, so pages thin — possibly to zero — while `isDone` stays false. Per-call reads stay flat and limited.

These mechanics explain existing filtered reads. They do not permit new scans. Rules:

- **Never treat an empty page as "done".** An empty page can follow JS post-filtering or a budget split. Only `isDone` ends pagination; continue with `continueCursor` whenever it is false.
- Filtering before or after pagination scans the same candidates. Neither is a fallback for a missing index. Fetching more pages to refill a filtered page also scans.
- Native short pages and `SplitRequired` pages remain valid. A page-size or read budget does not justify removing rows to implement a filter. Apply the root rules' bounded-set or background-work exceptions only where their bound or purpose is explicit.
- If a predicate needs other reads, do not add a `filterWith` page walk. Design an index for the result and account for its write cost. `files_pending_list.list_files_pending_updates` now pages `files_pending_list_rows`, which the pending overlay flush writes for actual proposals.
- New reads do not build pages by hand. Only `.paginate()` reads an index range for a page: no loop that walks an index, and no new `stream(...).filterWith(...)`. When several ordered streams must merge, each stream is its own query, and the merge runs outside the query (in the browser, or in the agent's action). A query that calls `ctx.runQuery` does not get around this: the live backend counts paginated reads across the nested child queries too, and a second one fails with "This query function ran multiple paginated queries" (verified 2026-10-21 with two `files_visible:internal_page` calls in one `--inline-query`; `convex-test` does not enforce it). Mutations are not limited: on 2026-10-22 a probe mutation ran two `.paginate()` calls of its own, two paginating child queries, and one of each, and all passed, while the same two child queries failed in a query. So Move's page units and transfer discovery may page child queries one after another inside one mutation. For a `.paginate()` page that is too big for its per-row reads, use `files_tree_db_page_needs_split` and `files_tree_db_page_split_required` from `files_tree_db.ts`. `files_tree.list_tree_children_sorted` shows their use.
- UI directory pages carry `directoryView` beside the native cursor. Continuations and split
  children send it as `pageView`. On a stale tag a [pinned tree or table cohort](../../files-explorer-tree/SKILL.md#data-path)
  waits for its normal page. A stale normal tag or native InvalidCursor starts a new pagination
  ID and refills the requested extent. Never decode or change a native cursor. Merge only matching
  directory tags. Global saved search takes `savedStream` and `searchGeneration`, and the metadata search binds its cursor to `searchGeneration`. Shared roots take `savedStream`.
- Older hand-built pages (`plugins_data.ts`, near its `endCursor` comments) must keep the hook's contract until they are replaced. With an `endCursor`, ignore `numItems`, return every row up to it, and return `continueCursor === endCursor` with `isDone: false`. A cap that stops the page first returns `pageStatus: "SplitRequired"` with a `splitCursor` strictly inside the page. A cursor that does not match the request throws a `ConvexError` with `InvalidCursor` in its message and the data fields `isConvexSystemError: true` and `paginationError: "InvalidCursor"`. Never throw it for a first page with no cursor and no `endCursor`: the hook would retry that page forever.

## Exact windows: subtract one user's hidden docs from a saved page

This describes existing pending-overlay code. Do not copy it as a scalable design for a new read. Bounding hide lookups to one saved page reduces per-page work, but many fully hidden saved pages still form a scan.

The existing read takes a saved page with `.paginate()`, reads the matching hide-key windows, and drops hidden saved node ids with a `Set`.

- The hide table (`files_pending_hides`) mirrors each saved name and path index the read uses, plus `userId`. The hide query uses the mirror of the saved page's index. It mirrors no `updatedAt` index, because then every content Save would rewrite every user's hide. A page in update order reads each saved node's hide by `by_savedNode_user` instead.
- Convex bounds one field per range, so a key of several fields needs a split. `files_pending_overlay_window_ranges` in `server/files-pending-overlay.ts` builds the ranges: at most `2k - 1` for `k` key fields. For a `desc` page, the first key is the larger one.
- The current code reads at most one hide per page row from these windows, then falls back to per-row reads. There is one hide per user and saved doc. A hide exists only while its saved doc is active, and the flush updates its copied fields with the saved write. Key ties and total candidate pages still need a bound; the window alone is not a proof of scalable reads.
- Agent reads run once from an action and never rerun, so they need no split guard. A browser query with per-row reads still needs the split guard.

## Query cache and composition

Convex query results are automatically cached by the client and kept consistent via subscriptions. In this codebase, treat query-cache reuse as a first-class design constraint when shaping public queries.

- Prefer reusing an existing generic query over adding a new narrowly tailored wrapper query that returns nearly the same data.
- Favor stable, composable query shapes that multiple screens can call with the same args and therefore share the same cache entry.
- Public queries should usually return domain docs or small reusable domain shapes, not UI-specific view models that join unrelated data only for one screen.
- Do not optimize primarily for "fewer client-side requests". A few extra client-side queries are acceptable, especially when they can run in parallel or hit warm cache.
- It is often better to compose 2-3 smaller queries in the client than to create one larger query whose cache entry is more specific and gets invalidated or busted more often.
- Once the client has stable ids, prefer repeated single-id public queries over public batch/list wrapper queries. Single-id query results are lower-level cache primitives that more screens can reuse, and unrelated writes to one item do not invalidate a larger joined list result.
- The same rule applies to per-row UI subscriptions: many small per-id `useQuery`/`useQueries` subscriptions are the preferred shape, not a problem to batch away. Each entry caches and invalidates on its own, and every other surface asking about the same id shares the same cache entry.
- Memoize the descriptor object passed directly to `useQueries`, including an empty `{}`. Its React subscription depends on that object's identity. A fresh object on every render can cause a render loop. Use stable inputs for the memo and cover subscription changes with the real Convex hooks; mocking `useQueries` hides this contract.
- Avoid public list or batch queries whose only job is joining known ids for one UI. Introduce a combined query only when the combined shape is a real shared domain API, when backend authorization requires resolving the data together, or when the client composition has a concrete measured performance problem.
- Small waterfalls are acceptable when they preserve better cache reuse and query composability.
- When the UI only needs app-owned profile fields, prefer a reusable query with the correct audience and authorization over creating a "current X view model" query only to reshape the payload.

Practical implication for this repo:

- For the current user's own profile, reuse the current-user-safe profile query from both surfaces. For another user's profile, use only a public-safe display-profile query that enforces the required tenant or audience scope. `users_anagraphics.get_anagraphic` is the worked example: it requires an identity, returns display name and avatar for any `users` id because those render cross-tenant, and blanks `email` for anyone but the caller. Field-level audience beats a second query when only one field has a narrower audience. When a screen needs that withheld field, add a query whose arguments can prove the narrower audience — `users_anagraphics.get_workspace_member_anagraphic` is the Users-page example — instead of widening the generic query.

# Mutation wrapper and leaf modules

Import `mutation` and `internalMutation` from `convex/functions.ts`, never from `_generated/server`. The wrapper captures writes to the pending overlay's source tables and flushes the overlay once, at the end of the same transaction (see the `files-agent-pending-updates` skill, "Pending overlay"). `convex/functions.test.ts` fails on a direct import.

- Write table first: `ctx.db.patch("files_nodes", id, ...)`. An id-only write to a source table throws.
- `convex/functions.ts` and the flush module `server/files-pending-overlay.ts` are leaf modules. A leaf module imports only `convex/_generated`, `shared/`, `common/`, npm packages and other leaf modules (for example `server/files-visible-resolve.ts`). It never imports another `convex/*.ts` module or `server/files.ts`: every mutation module imports the wrapper, so one app import there pulls dozens of modules into each of them. Move a helper the flush needs to `shared/` first. The same test follows the wrapper's value imports and fails when they reach a `convex/` module.
- A loop that asks "can I do more?" calls `files_subtree_ops_db_is_near_limits`, which flushes first, so the check counts the overlay's work too.

Move's ordinary page units use `files_move_pages` through sequential `ctx.runQuery` calls.
Each child owns one native pagination journal. It shares the mutation's transaction and budgets.
Keep writes, dirty marks, access checks and the flush in the wrapped parent. Never use
`useStaleSnapshot`: a later drain page must see docs tagged or removed by earlier units.
The child module imports only validators, schema and generated server registration. It must not
import the Move writer graph. Each unit returns to the parent's flushed budget check.
Parent-native pages, heavy content and publication still end their transaction.

Saved job phases and their native cursors form one data contract. Keep existing phase numbers
when adding work; append phases or migrate that contract. A check that finds no active jobs
does not stop new jobs from starting during deployment.

# Migrations

Load the [Convex migrations skill](../../convex-migrations/SKILL.md) before designing or running a migration. It owns the rollout phases, commands, operator checks, and component API details.

In this repo, add data migrations to [packages/app/convex/migrations.ts](../../../../packages/app/convex/migrations.ts) with the existing `app_migrations` component:

- Define each per-doc migration with `app_migrations.define(...)` and make `migrateOne` idempotent.
- Export a named runner such as `run_backfill_example = app_migrations.runner(internal.migrations.backfill_example)`.
- Use a hand-written `internalMutation` only for custom work that the component cannot express.
- The component handles bounded batches. `app_migrations` passes the app `schema` and the wrapped `internalMutation` from `convex/functions.ts`, so `customRange` can read through an index, and a migration's writes to the pending overlay's source tables flush like any other mutation.
- When existing data must remain usable, keep the rollout in separate compatibility, run, and tighten phases. If approved development data is disposable, follow the root clean-slate rule and the `dev-data-reset` skill instead of adding compatibility code. Inspect the target deployment, dry-run risky work, run to completion, and verify stored docs before tightening the schema.
- Delete children before parents only when the migration actually removes related docs.

From the repository root, run a named migration with:

```powershell
vp env exec pnpm --dir packages/app exec convex run "migrations:run_<migration_name>"
```

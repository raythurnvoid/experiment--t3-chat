import { ConvexError } from "convex/values";
import type { KeysOfUnion, LiteralUnion } from "type-fest";

export const is_browser = ((/* iife */) => {
	function value() {
		if (typeof globalThis.window === "undefined") {
			return false;
		}

		if (typeof globalThis.window.DOMParser !== "function") {
			return false;
		}

		try {
			new globalThis.window.DOMParser();
			return true;
		} catch {
			return false;
		}
	}

	let cache: ReturnType<typeof value> | undefined;

	return function is_browser() {
		return (cache ??= value());
	};
})();

/**
 * Clamp a value between a minimum and maximum.
 *
 * @example
 *
 * ```ts
 * math_clamp(10, 0, 100); // 10
 * math_clamp(200, 0, 100); // 100
 * math_clamp(-10, 0, 100); // 0
 * ```
 **/
export function math_clamp(args: { value: number; min: number; max: number }) {
	const { value, min, max } = args;

	return Math.min(Math.max(value, min), max);
}

/**
 * Keep the first `maxChars` UTF-16 code units of `text`, and never cut a character in half. A
 * character outside the basic range takes two code units, so a cut at a fixed count can land between
 * them, and Convex refuses a string that holds half a character (`.agents/skills/convex/SKILL.md`:
 * strings "must be valid Unicode sequences"). Every app cut of user, model or command text by length
 * goes through here. Same rule as the chunk cut in server/files-plain-text-chunking.ts. A cut is not
 * the only way to get half a character, so `bash_text_well_formed` repairs what a script printed.
 */
export function text_head(text: string, maxChars: number) {
	if (text.length <= maxChars) return text;
	const codeUnit = text.charCodeAt(maxChars - 1);
	// A high surrogate at the last kept position is the first half of a character. Drop it.
	const end = codeUnit >= 0xd800 && codeUnit <= 0xdbff ? maxChars - 1 : maxChars;
	return text.slice(0, end);
}

function is_convex_runtime() {
	if (is_browser()) {
		return false;
	}

	return Boolean(
		process.env.CONVEX_CLOUD_URL ||
		process.env.CONVEX_SITE_URL ||
		process.env.CONVEX_URL ||
		process.env.VITE_CONVEX_HTTP_URL,
	);
}

export function should_never_happen(
	errorMessage: LiteralUnion<"Missing deps", string>,
	errorData: Record<string, any> = {},
) {
	console.error("[should_never_happen]", errorMessage, errorData);

	const isDev = ((/* iife */) => {
		try {
			// Vite in the browser/dev server.
			return Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
		} catch {
			// The runtime does not support `import.meta`.
			// This can happen in convex functions.
		}

		const nodeEnv = process.env.NODE_ENV;
		return nodeEnv != null ? nodeEnv !== "production" : false;
	})();

	if (isDev) {
		// eslint-disable-next-line no-debugger
		debugger;
	}

	if (is_convex_runtime()) {
		let convexData = errorData;
		try {
			convexData = structuredClone(errorData);
		} catch {}

		return new ConvexError({
			message: `[should_never_happen] ${errorMessage}`,
			data: convexData as any,
		});
	}

	return new Error(
		"[should_never_happen] " +
			errorMessage +
			"\n\t" +
			JSON.stringify(errorData, (_key, value) => (value === undefined ? "<undefined>" : value), "\t"),
	);
}

export function json_strigify_ensured(value: unknown, space: string | number = "\t") {
	try {
		const json = JSON.stringify(value, null, space);
		return json ?? String(value);
	} catch {
		return String(value);
	}
}

type ExtractTypeByProperty<O extends object, P extends KeysOfUnion<O>> = Extract<O, { [K in P]?: any }>;

type ExtractTypeByPropertyAndAssertNotUndefined<O extends object, P extends KeysOfUnion<O>> = ExtractTypeByProperty<
	O,
	P
> & {
	[K in P]: Exclude<ExtractTypeByProperty<O, K>[K], undefined>;
};

export function has_defined_property<O extends object, P extends KeysOfUnion<O>>(
	obj: O,
	property: P,
): obj is ExtractTypeByPropertyAndAssertNotUndefined<O, P> {
	return (
		property in obj &&
		/* @ts-expect-error */
		obj[property] !== undefined
	);
}

export function omit_properties<O extends object, P extends KeysOfUnion<O>>(
	obj: O,
	propertiesToExclude: Array<P> | Set<P>,
): Omit<O, P> {
	const propertiesToExcludeSet =
		propertiesToExclude instanceof Set ? propertiesToExclude : new Set(propertiesToExclude);

	const result = {} as Omit<O, P>;

	for (const key of Reflect.ownKeys(obj)) {
		if (propertiesToExcludeSet.has(key as P)) {
			continue;
		}

		Reflect.set(result, key, Reflect.get(obj, key));
	}

	return result;
}

export function assume_type<T>(v: any): asserts v is T {}

// #region composite ids
/**
 * Registry of supported composite-id tuple shapes grouped by owning context.
 *
 * Each key is the context passed as the first argument to `composite_id`.
 *
 * Each value is the exact tuple shape allowed after that context: the first
 * tuple item is the stable ID kind/prefix, and the remaining items are the
 * positional fields joined into the final ID.
 */
export type AppCompositeIds = {
	rooms: [kind: "files_nodes", organizationId: string, workspaceId: string, nodeId: string];
	billing:
		| [kind: "manual_credit", userId: string, timestamp: number]
		| [
				kind: "file_save",
				billedUserId: string,
				actorUserId: string,
				organizationId: string,
				workspaceId: string,
				nodeId: string,
				/**
				 * Which version of the file this save produced. It only has to make the id unique
				 * per save. A collaborative save uses `<yjsLastSequenceId>:<newSequence>`: the Yjs
				 * sequence alone is not enough, because turning collaboration off and on again
				 * starts a new lineage doc at sequence 0, and Polar drops an event whose id it has
				 * already seen. A non-collaborative save uses the new version snapshot id.
				 */
				version: string,
		  ]
		| [
				kind: "file_upload",
				billedUserId: string,
				actorUserId: string,
				organizationId: string,
				workspaceId: string,
				chargeKey: string,
		  ]
		| [
				kind: "plugin_volume_file_write",
				billedUserId: string,
				actorUserId: string,
				organizationId: string,
				workspaceId: string,
				assetId: string,
		  ]
		| [
				kind: "monthly_credit",
				userId: string,
				subscriptionId: string,
				/**
				 * The start of the period in ISO 8601 format (YYYY-MM-DD).
				 */
				periodStart: string,
		  ]
		| [
				kind: "ai_model_call",
				billedUserId: string,
				actorUserId: string,
				organizationId: string,
				workspaceId: string,
				/**
				 * One provider request. An SDK retry is a new request with a new id.
				 */
				modelCallId: string,
		  ]
		| [
				kind: "ai_model_call_image",
				billedUserId: string,
				actorUserId: string,
				organizationId: string,
				workspaceId: string,
				modelCallId: string,
				/**
				 * The provider's id for one finished picture. One request can draw several.
				 */
				imageCallId: string,
		  ]
		| [
				kind: "browser_usage",
				billedUserId: string,
				actorUserId: string,
				organizationId: string,
				workspaceId: string,
				/**
				 * The `files_browser_sessions` doc id. One session is billed with one event.
				 */
				sessionId: string,
		  ];
	plugin:
		| [kind: "upload_completed", eventId: string, installationId: string]
		| [kind: "run_requested", requestId: string, installationId: string]
		| [kind: "account_deleted", deletedUserId: string, installationId: string]
		| [kind: "ui_invoke", requestId: string, installationId: string];
};

/**
 * Build a type-safe app composite ID by selecting a context and one of that
 * context's registered tuple shapes.
 */
export function composite_id<const TContext extends keyof AppCompositeIds>(
	_context: TContext,
	...parts: AppCompositeIds[TContext]
) {
	// Keep this as a raw tuple join. Do not add context-specific behavior or
	// special cases based on argument values; callers own the exact tuple they pass.
	return composite_key(...parts);
}

export function composite_key(...parts: Array<string | number>) {
	return parts.join("::");
}
// #endregion composite ids

// #region lru cache
/**
 * Minimal in-memory LRU cache backed by Map insertion order.
 *
 * Map insertion order tracks recency: writes and cache hits delete then set a
 * key to move it to the newest slot. When over capacity, the first map key is
 * the least recently used entry and is evicted.
 */
export class LruCache<K, V> {
	private map = new Map<K, V>();

	constructor(private maxEntries: number) {}

	get(key: K) {
		const value = this.map.get(key);
		if (value !== undefined) {
			// Cache hits refresh recency because Map insertion order powers the LRU.
			this.map.delete(key);
			this.map.set(key, value);
		}
		return value;
	}

	set(key: K, value: V) {
		if (this.map.has(key)) {
			this.map.delete(key);
		}
		this.map.set(key, value);

		while (this.map.size > this.maxEntries) {
			const oldest = this.map.keys().next().value!;
			this.map.delete(oldest);
		}
	}

	clear() {
		this.map.clear();
	}
}
// #endregion lru cache

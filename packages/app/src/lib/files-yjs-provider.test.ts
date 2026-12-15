import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { files_PresenceStore } from "./files.ts";
import { files_yjs_Provider, type files_yjs_Provider_Args } from "./files-yjs-provider.ts";
import { files_yjs_preload_snapshot } from "./files-yjs-snapshot.ts";

type PromiseConstructorWithTry = Omit<PromiseConstructor, "try"> & {
	try?: <T>(callback: () => T | PromiseLike<T>) => Promise<Awaited<T>>;
};

type TestPresenceStoreData = ConstructorParameters<typeof files_PresenceStore>[0]["data"];

type MockIncrementalUpdate = {
	sequence: number;
	update: ArrayBuffer;
	origin: {
		type: "USER_EDIT";
		sessionId: string;
	};
};

/**
 * `lastSequence` defaults to the newest update in `updates`, as when no save deleted any update.
 */
type MockIncrementalUpdates = {
	yjsLastSequenceId: string;
	lastSequence?: number;
	updates: MockIncrementalUpdate[];
} | null;

type MockPushUpdateArgs = {
	membershipId: string;
	nodeId: string;
	update: ArrayBuffer;
	sessionId: string;
	expectedYjsLastSequenceId: string;
};

const appConvexMock = vi.hoisted(() => {
	let watcherResult: MockIncrementalUpdates = null;
	let watcherCallback: (() => void) | null = null;

	const files_u8_to_array_buffer = (u8: Uint8Array) => {
		if (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength) {
			return u8.buffer as ArrayBuffer;
		}

		return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
	};

	const files_u8_equals = (a: Uint8Array, b: Uint8Array) => {
		if (a.byteLength !== b.byteLength) return false;

		for (let i = 0; i < a.byteLength; i++) {
			if (a[i] !== b[i]) return false;
		}

		return true;
	};

	const files_yjs_doc_is_diff_update_empty = (diffUpdate: Uint8Array) => {
		return diffUpdate.byteLength === 0 || files_u8_equals(diffUpdate, new Uint8Array([0, 0]));
	};

	const unsubscribe = vi.fn();
	const watcher = {
		localQueryResult: vi.fn(() => watcherResult),
		onUpdate: vi.fn((callback: () => void) => {
			watcherCallback = callback;
			return unsubscribe;
		}),
	};

	const app_convex = {
		action: vi.fn(),
		mutation: vi.fn(),
		query: vi.fn(),
		watchQuery: vi.fn(() => watcher),
	};

	return {
		app_convex,
		app_convex_api: {
			files_yjs_load: {
				yjs_prepare_doc_last_snapshot: "yjs_prepare_doc_last_snapshot",
				get_file_last_yjs_sequence: "get_file_last_yjs_sequence",
				yjs_get_incremental_updates: "yjs_get_incremental_updates",
			},
			files_nodes: {
				yjs_push_update: "yjs_push_update",
			},
		},
		emitIncrementalUpdates(result: MockIncrementalUpdates) {
			watcherResult = result && {
				...result,
				lastSequence: result.lastSequence ?? Math.max(0, ...result.updates.map((update) => update.sequence)),
			};
			watcherCallback?.();
		},
		files_u8_equals,
		files_u8_to_array_buffer,
		files_yjs_doc_is_diff_update_empty,
		reset() {
			watcherResult = null;
			watcherCallback = null;
			unsubscribe.mockClear();
			watcher.localQueryResult.mockClear();
			watcher.onUpdate.mockClear();
			app_convex.action.mockReset();
			app_convex.mutation.mockReset();
			app_convex.query.mockReset();
			app_convex.watchQuery.mockReset();
			app_convex.watchQuery.mockReturnValue(watcher);
		},
	};
});

vi.mock("@/lib/app-convex-client.ts", () => ({
	app_convex: appConvexMock.app_convex,
	app_convex_api: appConvexMock.app_convex_api,
}));

const promiseConstructor = Promise as PromiseConstructorWithTry;
const originalPromiseTry = promiseConstructor.try;

function createEmptySnapshotUpdate() {
	return appConvexMock.files_u8_to_array_buffer(Y.encodeStateAsUpdate(new Y.Doc()));
}

function createPresenceStore() {
	const localSessionId = "session_local";
	const localUserId = "user_local";

	return new files_PresenceStore({
		data: {
			sessionToken: "session_token",
			sessions: [{ sessionId: localSessionId, userId: localUserId }],
			sessionsData: {
				[localSessionId]: {
					color: "#000000",
				},
			},
			usersAnagraphics: {
				[localUserId]: {
					displayName: "Local User",
				} as TestPresenceStoreData["usersAnagraphics"][string],
			},
		},
		localSessionId,
		onSetSessionData: vi.fn(),
	});
}

function getRootDoc(provider: files_yjs_Provider) {
	return provider.getYDoc();
}

async function flushMicrotasks() {
	for (let i = 0; i < 8; i++) {
		await Promise.resolve();
	}
}

async function advanceTimersByTime(ms: number) {
	await vi.advanceTimersByTimeAsync(ms);
	await flushMicrotasks();
}

async function createReadyProvider(args: { editable?: boolean } = {}) {
	const presenceStore = createPresenceStore();
	const emptySnapshotUpdate = createEmptySnapshotUpdate();
	appConvexMock.app_convex.action.mockResolvedValue({
		snapshot: {
			sequence: 0,
		},
		snapshotUrl: "https://r2.test/snapshot",
		yjsLastSequenceId: "last_sequence_id",
	});
	appConvexMock.app_convex.query.mockResolvedValue(null);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(emptySnapshotUpdate)),
	);

	const provider = new files_yjs_Provider({
		membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
		nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
		expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
		presenceStore,
		editable: args.editable ?? true,
	});

	appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });
	await flushMicrotasks();
	expect(provider.getStatus()).toBe("synchronized");

	return {
		presenceStore,
		provider,
		rootDoc: getRootDoc(provider),
	};
}

function insertText(rootDoc: Y.Doc, text: string) {
	const yText = rootDoc.getText("content");
	yText.insert(yText.length, text);
}

function getMutationUpdate(callIndex: number) {
	const call = appConvexMock.app_convex.mutation.mock.calls[callIndex];
	if (!call) {
		throw new Error(`Missing yjs_push_update mutation call at index ${callIndex}`);
	}

	return (call[1] as MockPushUpdateArgs).update;
}

function emitLocalAck(args: { sequence: number; sessionId: string; update: ArrayBuffer }) {
	appConvexMock.emitIncrementalUpdates({
		yjsLastSequenceId: "last_sequence_id",
		updates: [
			{
				sequence: args.sequence,
				update: args.update,
				origin: {
					type: "USER_EDIT",
					sessionId: args.sessionId,
				},
			},
		],
	});
}

beforeAll(() => {
	if (!promiseConstructor.try) {
		promiseConstructor.try = <T>(callback: () => T | PromiseLike<T>) => Promise.resolve(callback());
	}
});

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	appConvexMock.reset();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

afterAll(() => {
	if (originalPromiseTry) {
		promiseConstructor.try = originalPromiseTry;
	} else {
		delete promiseConstructor.try;
	}
});

describe("files_yjs_Provider snapshot sync", () => {
	test("syncs with an update log that was loaded before it subscribed", async () => {
		appConvexMock.app_convex.action.mockResolvedValue({
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "last_sequence_id",
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(createEmptySnapshotUpdate())),
		);
		// The files route warmed up the query, so no later update comes.
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });

		const provider = new files_yjs_Provider({
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});
		await flushMicrotasks();

		expect(provider.getStatus()).toBe("synchronized");
		provider.destroy();
	});

	test("starts snapshot loading before mount and uses that one read in the provider", async () => {
		const snapshotDoc = new Y.Doc();
		snapshotDoc.getText("content").insert(0, "Welcome");
		const snapshotUpdate = appConvexMock.files_u8_to_array_buffer(Y.encodeStateAsUpdate(snapshotDoc));
		appConvexMock.app_convex.action.mockResolvedValue({
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "last_sequence_id",
		});
		appConvexMock.app_convex.query.mockResolvedValue({ yjsLastSequenceId: "last_sequence_id", lastSequence: 0 });
		const fetchMock = vi.fn(async (_url: string, _options?: RequestInit) => new Response(snapshotUpdate));
		vi.stubGlobal("fetch", fetchMock);
		const args = {
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
		};
		const cancel = files_yjs_preload_snapshot(args);
		expect(appConvexMock.app_convex.action).toHaveBeenCalledOnce();
		await flushMicrotasks();
		expect(fetchMock).toHaveBeenCalledOnce();

		const provider = new files_yjs_Provider({
			...args,
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});
		cancel();
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });
		await flushMicrotasks();
		expect(provider.getStatus()).toBe("synchronized");
		expect(getRootDoc(provider).getText("content").toString()).toBe("Welcome");
		expect(appConvexMock.app_convex.action).toHaveBeenCalledOnce();
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
		expect(appConvexMock.app_convex.query).toHaveBeenCalledWith("get_file_last_yjs_sequence", args);
		provider.destroy();

		const replacement = new files_yjs_Provider({
			...args,
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });
		await flushMicrotasks();
		expect(replacement.getStatus()).toBe("synchronized");
		expect(getRootDoc(replacement)).not.toBe(getRootDoc(provider));
		expect(appConvexMock.app_convex.action).toHaveBeenCalledTimes(2);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		replacement.destroy();
		snapshotDoc.destroy();
	});

	test.each(["membershipId", "nodeId"] as const)("does not use a preload for another %s", async (field) => {
		appConvexMock.app_convex.action.mockResolvedValue({
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "last_sequence_id",
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(createEmptySnapshotUpdate())),
		);
		const args = {
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
		};
		const cancel = files_yjs_preload_snapshot(args);
		const provider = new files_yjs_Provider({
			...args,
			[field]: "other" as (typeof args)[typeof field],
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });
		await flushMicrotasks();
		expect(provider.getStatus()).toBe("synchronized");
		expect(appConvexMock.app_convex.action).toHaveBeenCalledTimes(2);
		expect(appConvexMock.app_convex.query).not.toHaveBeenCalled();
		provider.destroy();
		cancel();
	});

	test("cancels an abandoned preload before its action starts a byte fetch", async () => {
		const prepared = Promise.withResolvers<{
			snapshot: { sequence: number };
			snapshotUrl: string;
			yjsLastSequenceId: string;
		}>();
		appConvexMock.app_convex.action.mockReturnValue(prepared.promise);
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const cancel = files_yjs_preload_snapshot({
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
		});
		cancel();
		prepared.resolve({
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "last_sequence_id",
		});
		await flushMicrotasks();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test.each(["action", "fetch", "sequence"] as const)("retries a preload after its %s fails", async (phase) => {
		const prepared = {
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "last_sequence_id",
		};
		appConvexMock.app_convex.action.mockResolvedValue(prepared);
		if (phase === "action") appConvexMock.app_convex.action.mockRejectedValueOnce(new Error("Storage unavailable"));
		appConvexMock.app_convex.query.mockResolvedValue({ yjsLastSequenceId: "last_sequence_id", lastSequence: 0 });
		if (phase === "sequence") appConvexMock.app_convex.query.mockRejectedValueOnce(new Error("Disconnected"));
		const fetchMock = vi.fn(async () => new Response(createEmptySnapshotUpdate()));
		if (phase === "fetch") fetchMock.mockRejectedValueOnce(new Error("Storage unavailable"));
		vi.stubGlobal("fetch", fetchMock);
		const args = {
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
		};
		files_yjs_preload_snapshot(args);
		await flushMicrotasks();
		const provider = new files_yjs_Provider({
			...args,
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });
		await advanceTimersByTime(500);
		expect(provider.getStatus()).toBe("synchronized");
		expect(appConvexMock.app_convex.action).toHaveBeenCalledTimes(2);
		expect(fetchMock).toHaveBeenCalledTimes(phase === "action" ? 1 : 2);
		provider.destroy();
	});

	test("keeps a null answer as a refused read after it asks again past a null preload", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		appConvexMock.app_convex.action.mockResolvedValue(null);
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const args = {
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
		};
		files_yjs_preload_snapshot(args);
		const provider = new files_yjs_Provider({
			...args,
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });
		await advanceTimersByTime(6000);
		expect(provider.getStatus()).toBe("loading");
		expect(provider.loadFailed).toBe(true);
		expect(appConvexMock.app_convex.action).toHaveBeenCalledTimes(2);
		expect(fetchMock).not.toHaveBeenCalled();
		appConvexMock.app_convex.action.mockResolvedValue({
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "last_sequence_id",
		});
		fetchMock.mockResolvedValue(new Response(createEmptySnapshotUpdate()));
		provider.unpause();
		await flushMicrotasks();
		expect(provider.getStatus()).toBe("synchronized");
		expect(appConvexMock.app_convex.action).toHaveBeenCalledTimes(3);
		provider.destroy();
	});

	test("loads the file when a preload refused the read before access came back", async () => {
		const snapshotDoc = new Y.Doc();
		snapshotDoc.getText("content").insert(0, "Shared text");
		const snapshotUpdate = appConvexMock.files_u8_to_array_buffer(Y.encodeStateAsUpdate(snapshotDoc));
		// The page loaded while the user had no access, so the preload answered null.
		appConvexMock.app_convex.action.mockResolvedValueOnce(null).mockResolvedValue({
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "last_sequence_id",
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(snapshotUpdate)),
		);
		const args = {
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
		};
		files_yjs_preload_snapshot(args);
		await flushMicrotasks();

		const provider = new files_yjs_Provider({
			...args,
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });
		await flushMicrotasks();
		expect(provider.getStatus()).toBe("synchronized");
		expect(provider.loadFailed).toBe(false);
		expect(getRootDoc(provider).getText("content").toString()).toBe("Shared text");
		provider.destroy();
		snapshotDoc.destroy();
	});

	test("refuses a preload when read access is lost before its current sequence read", async () => {
		const snapshotDoc = new Y.Doc();
		snapshotDoc.getText("content").insert(0, "Private text");
		const snapshotUpdate = appConvexMock.files_u8_to_array_buffer(Y.encodeStateAsUpdate(snapshotDoc));
		appConvexMock.app_convex.action.mockResolvedValue({
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "last_sequence_id",
		});
		appConvexMock.app_convex.query.mockResolvedValue(null);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(snapshotUpdate)),
		);
		const args = {
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
		};
		files_yjs_preload_snapshot(args);
		const provider = new files_yjs_Provider({
			...args,
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });
		await advanceTimersByTime(6000);
		expect(provider.loadFailed).toBe(true);
		expect(provider.getStatus()).toBe("loading");
		expect(getRootDoc(provider).getText("content").toString()).toBe("");
		expect(appConvexMock.app_convex.action).toHaveBeenCalledOnce();
		provider.destroy();
		snapshotDoc.destroy();
	});

	test.each(["bytes", "head"] as const)(
		"does not apply a preload after destruction during its %s read",
		async (phase) => {
			const snapshotDoc = new Y.Doc();
			snapshotDoc.getText("content").insert(0, "Late text");
			const snapshotUpdate = appConvexMock.files_u8_to_array_buffer(Y.encodeStateAsUpdate(snapshotDoc));
			const bytes = Promise.withResolvers<ArrayBuffer>();
			const head = Promise.withResolvers<{ yjsLastSequenceId: string; lastSequence: number }>();
			appConvexMock.app_convex.action.mockResolvedValue({
				snapshot: { sequence: 0 },
				snapshotUrl: "https://r2.test/snapshot",
				yjsLastSequenceId: "last_sequence_id",
			});
			appConvexMock.app_convex.query.mockReturnValue(head.promise);
			const fetchMock = vi.fn(async (_url: string, _options?: RequestInit) => ({
				ok: true,
				arrayBuffer: () => bytes.promise,
			}));
			vi.stubGlobal("fetch", fetchMock);
			const args = {
				membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
				nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
			};
			files_yjs_preload_snapshot(args);
			const provider = new files_yjs_Provider({
				...args,
				expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
				presenceStore: createPresenceStore(),
				editable: true,
			});
			const rootDoc = getRootDoc(provider);
			appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });
			if (phase === "head") bytes.resolve(snapshotUpdate);
			await flushMicrotasks();
			expect(appConvexMock.app_convex.query).toHaveBeenCalledTimes(phase === "head" ? 1 : 0);
			provider.destroy();
			expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
			bytes.resolve(snapshotUpdate);
			head.resolve({ yjsLastSequenceId: "last_sequence_id", lastSequence: 0 });
			await flushMicrotasks();
			expect(rootDoc.getText("content").toString()).toBe("");
			expect(provider.getStatus()).not.toBe("synchronized");
			expect(appConvexMock.app_convex.action).toHaveBeenCalledOnce();
			snapshotDoc.destroy();
		},
	);

	test.each(["compacted", "gap", "late compaction", "new lineage"] as const)(
		"loads a fresh snapshot when the preload has %s",
		async (change) => {
			const latestDoc = new Y.Doc();
			latestDoc.getText("content").insert(0, "Saved elsewhere");
			const latestUpdate = appConvexMock.files_u8_to_array_buffer(Y.encodeStateAsUpdate(latestDoc));
			const lastSequence = change === "gap" ? 2 : 1;
			appConvexMock.app_convex.action
				.mockResolvedValueOnce({
					snapshot: { sequence: 0 },
					snapshotUrl: "https://r2.test/old",
					yjsLastSequenceId: "old_lineage",
				})
				.mockResolvedValue({
					snapshot: { sequence: lastSequence },
					snapshotUrl: "https://r2.test/current",
					yjsLastSequenceId: change === "new lineage" ? "current_lineage" : "old_lineage",
				});
			const sequenceRead = Promise.withResolvers<{ yjsLastSequenceId: string; lastSequence: number }>();
			appConvexMock.app_convex.query.mockReturnValue(sequenceRead.promise);
			const fetchMock = vi.fn(
				async (url: string) => new Response(url.endsWith("/old") ? createEmptySnapshotUpdate() : latestUpdate),
			);
			vi.stubGlobal("fetch", fetchMock);
			const args = {
				membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
				nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
			};
			files_yjs_preload_snapshot(args);
			await flushMicrotasks();
			const lineage = change === "new lineage" ? "current_lineage" : "old_lineage";
			const provider = new files_yjs_Provider({
				...args,
				expectedYjsLastSequenceId: lineage as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
				presenceStore: createPresenceStore(),
				editable: true,
			});
			const packet: MockIncrementalUpdate = {
				sequence: lastSequence,
				update: latestUpdate,
				origin: { type: "USER_EDIT", sessionId: "other_session" },
			};
			appConvexMock.emitIncrementalUpdates({
				yjsLastSequenceId: lineage,
				updates: change === "gap" || change === "late compaction" ? [packet] : [],
			});
			await flushMicrotasks();
			if (change === "late compaction") {
				// Materialization removes the packet while the current sequence read waits.
				appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: lineage, updates: [] });
			}
			sequenceRead.resolve({ yjsLastSequenceId: lineage, lastSequence });
			await flushMicrotasks();
			expect(provider.getStatus()).toBe("synchronized");
			expect(getRootDoc(provider).getText("content").toString()).toBe("Saved elsewhere");
			expect(appConvexMock.app_convex.action).toHaveBeenCalledTimes(2);
			expect(fetchMock).toHaveBeenCalledTimes(2);
			provider.destroy();
			latestDoc.destroy();
		},
	);

	test("joins a preloaded snapshot with its complete update prefix", async () => {
		const savedDoc = new Y.Doc();
		savedDoc.getText("content").insert(0, "Welcome");
		const snapshot = appConvexMock.files_u8_to_array_buffer(Y.encodeStateAsUpdate(savedDoc));
		savedDoc.getText("content").insert(7, " remote");
		const update = appConvexMock.files_u8_to_array_buffer(Y.encodeStateAsUpdate(savedDoc));
		appConvexMock.app_convex.action.mockResolvedValue({
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "last_sequence_id",
		});
		appConvexMock.app_convex.query.mockResolvedValue({ yjsLastSequenceId: "last_sequence_id", lastSequence: 1 });
		const fetchMock = vi.fn(async () => new Response(snapshot));
		vi.stubGlobal("fetch", fetchMock);
		const args = {
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
		};
		files_yjs_preload_snapshot(args);
		const provider = new files_yjs_Provider({
			...args,
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});
		appConvexMock.emitIncrementalUpdates({
			yjsLastSequenceId: "last_sequence_id",
			updates: [{ sequence: 1, update, origin: { type: "USER_EDIT", sessionId: "session_local" } }],
		});
		await flushMicrotasks();
		expect(getRootDoc(provider).getText("content").toString()).toBe("Welcome remote");
		expect(provider.getStatus()).toBe("synchronized");
		expect(appConvexMock.app_convex.action).toHaveBeenCalledOnce();
		expect(fetchMock).toHaveBeenCalledOnce();
		provider.destroy();
		savedDoc.destroy();
	});

	test("retries failed R2 snapshot fetches before marking the provider synchronized", async () => {
		const presenceStore = createPresenceStore();
		const emptySnapshotUpdate = createEmptySnapshotUpdate();
		appConvexMock.app_convex.action.mockResolvedValue({
			snapshot: {
				sequence: 0,
			},
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "last_sequence_id",
		});
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockResolvedValueOnce(new Response(emptySnapshotUpdate));
		vi.stubGlobal("fetch", fetchMock);

		const provider = new files_yjs_Provider({
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore,
			editable: true,
		});

		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });
		await flushMicrotasks();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(provider.getStatus()).toBe("loading");

		await advanceTimersByTime(500);

		expect(appConvexMock.app_convex.action).toHaveBeenCalledTimes(2);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(provider.getStatus()).toBe("synchronized");

		provider.destroy();
	});

	test("waits for incremental updates from the same lineage as the snapshot", async () => {
		const presenceStore = createPresenceStore();
		const emptySnapshotUpdate = createEmptySnapshotUpdate();
		appConvexMock.app_convex.action.mockResolvedValue({
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "lineage_b",
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(emptySnapshotUpdate)),
		);

		const provider = new files_yjs_Provider({
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
			expectedYjsLastSequenceId: "lineage_b" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore,
			editable: true,
		});

		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "lineage_a", updates: [] });
		await flushMicrotasks();
		expect(provider.getStatus()).toBe("loading");

		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "lineage_b", updates: [] });
		await advanceTimersByTime(500);
		expect(provider.getStatus()).toBe("synchronized");

		provider.destroy();
	});

	test("loads the snapshot again when a save deleted the updates after an older snapshot", async () => {
		const savedDoc = new Y.Doc();
		savedDoc.getText("content").insert(0, "Saved elsewhere");
		const savedUpdate = appConvexMock.files_u8_to_array_buffer(Y.encodeStateAsUpdate(savedDoc));
		appConvexMock.app_convex.action
			.mockResolvedValueOnce({
				snapshot: { sequence: 0 },
				snapshotUrl: "https://r2.test/old",
				yjsLastSequenceId: "last_sequence_id",
			})
			.mockResolvedValue({
				snapshot: { sequence: 2 },
				snapshotUrl: "https://r2.test/current",
				yjsLastSequenceId: "last_sequence_id",
			});
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => new Response(url.endsWith("/old") ? createEmptySnapshotUpdate() : savedUpdate)),
		);

		const provider = new files_yjs_Provider({
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});
		// The save at sequence 2 deleted updates 1 and 2 before the query answered.
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", lastSequence: 2, updates: [] });
		await flushMicrotasks();
		expect(provider.getStatus()).toBe("loading");

		await advanceTimersByTime(500);
		expect(provider.getStatus()).toBe("synchronized");
		expect(getRootDoc(provider).getText("content").toString()).toBe("Saved elsewhere");
		expect(appConvexMock.app_convex.action).toHaveBeenCalledTimes(2);

		provider.destroy();
		savedDoc.destroy();
	});

	test("stops without the load-failed banner when the prepare action returns another lineage", async () => {
		appConvexMock.app_convex.action.mockResolvedValue({
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "lineage_b",
		});
		appConvexMock.app_convex.mutation.mockResolvedValue({ _yay: { newSequence: 1 } });
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(createEmptySnapshotUpdate())),
		);

		const provider = new files_yjs_Provider({
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
			expectedYjsLastSequenceId: "lineage_a" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});

		// The subscription shows the expected lineage first, then the newer one the action returned.
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "lineage_a", updates: [] });
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "lineage_b", updates: [] });
		await flushMicrotasks();
		expect(provider.getStatus()).toBe("loading");
		expect(provider.loadFailed).toBe(false);

		insertText(getRootDoc(provider), "held");
		await advanceTimersByTime(6000);
		expect(provider.loadFailed).toBe(false);
		expect(appConvexMock.app_convex.mutation).not.toHaveBeenCalled();

		provider.destroy();
	});

	test("stops without the load-failed banner when a newer lineage arrives before the snapshot is applied", async () => {
		appConvexMock.app_convex.action.mockResolvedValue({
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "lineage_a",
		});
		const fetchResult = Promise.withResolvers<Response>();
		const fetchMock = vi.fn(() => fetchResult.promise);
		vi.stubGlobal("fetch", fetchMock);

		const provider = new files_yjs_Provider({
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
			expectedYjsLastSequenceId: "lineage_a" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});

		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "lineage_a", updates: [] });
		await flushMicrotasks();
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// The lineage changes while the snapshot download is still running.
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "lineage_b", updates: [] });
		fetchResult.resolve(new Response(createEmptySnapshotUpdate()));
		await advanceTimersByTime(6000);

		expect(provider.getStatus()).toBe("loading");
		expect(provider.loadFailed).toBe(false);
		expect(appConvexMock.app_convex.action).toHaveBeenCalledTimes(1);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		provider.destroy();
	});
});

describe("files_yjs_Provider incoming updates", () => {
	test("ignores incremental updates from another lineage after sync", async () => {
		const { provider, rootDoc } = await createReadyProvider();
		const remoteDoc = new Y.Doc();
		remoteDoc.getText("content").insert(0, "remote");
		const remotePacket: MockIncrementalUpdate = {
			sequence: 1,
			update: appConvexMock.files_u8_to_array_buffer(Y.encodeStateAsUpdate(remoteDoc)),
			origin: { type: "USER_EDIT", sessionId: "session_remote" },
		};

		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "other_lineage", updates: [remotePacket] });
		expect(rootDoc.getText("content").toString()).toBe("");

		// The same packet on the expected lineage is applied, so the lineage check is the only
		// reason the first one was skipped.
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [remotePacket] });
		expect(rootDoc.getText("content").toString()).toBe("remote");

		provider.destroy();
	});

	test("loads the snapshot after a save deleted updates it missed, and keeps unsent typing", async () => {
		appConvexMock.app_convex.mutation.mockResolvedValue({ _yay: { newSequence: 3 } });
		const { provider, rootDoc } = await createReadyProvider();
		insertText(rootDoc, "typed");

		const savedDoc = new Y.Doc();
		savedDoc.getText("content").insert(0, "Saved elsewhere");
		const savedUpdate = appConvexMock.files_u8_to_array_buffer(Y.encodeStateAsUpdate(savedDoc));
		appConvexMock.app_convex.action.mockResolvedValue({
			snapshot: { sequence: 2 },
			snapshotUrl: "https://r2.test/current",
			yjsLastSequenceId: "last_sequence_id",
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(savedUpdate)),
		);

		// An API write at sequence 2 installed its snapshot and deleted updates 1 and 2.
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", lastSequence: 2, updates: [] });
		await flushMicrotasks();
		expect(rootDoc.getText("content").toString()).toContain("Saved elsewhere");
		expect(rootDoc.getText("content").toString()).toContain("typed");

		await advanceTimersByTime(500);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);
		const sentDoc = new Y.Doc();
		Y.applyUpdate(sentDoc, new Uint8Array(getMutationUpdate(0)));
		expect(sentDoc.getText("content").toString()).toBe("typed");

		provider.destroy();
		savedDoc.destroy();
		sentDoc.destroy();
	});
});

describe("files_yjs_Provider outgoing update queue", () => {
	test("debounces multiple local edits into one yjs push", async () => {
		appConvexMock.app_convex.mutation.mockResolvedValue({ _yay: { newSequence: 1 } });
		const { provider, rootDoc } = await createReadyProvider();

		insertText(rootDoc, "a");
		await advanceTimersByTime(250);
		insertText(rootDoc, "b");

		await advanceTimersByTime(499);
		expect(appConvexMock.app_convex.mutation).not.toHaveBeenCalled();

		await advanceTimersByTime(1);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);

		provider.destroy();
	});

	test("holds a local edit made before sync finishes until the document is confirmed", async () => {
		const prepareResult = Promise.withResolvers<{
			snapshot: { sequence: number };
			snapshotUrl: string;
			yjsLastSequenceId: string;
		}>();
		appConvexMock.app_convex.action.mockReturnValue(prepareResult.promise);
		appConvexMock.app_convex.mutation.mockResolvedValue({ _yay: { newSequence: 1 } });
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(createEmptySnapshotUpdate())),
		);

		const provider = new files_yjs_Provider({
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });

		insertText(getRootDoc(provider), "early");
		await advanceTimersByTime(1500);
		expect(provider.getStatus()).toBe("loading");
		expect(appConvexMock.app_convex.mutation).not.toHaveBeenCalled();

		prepareResult.resolve({
			snapshot: { sequence: 0 },
			snapshotUrl: "https://r2.test/snapshot",
			yjsLastSequenceId: "last_sequence_id",
		});
		await advanceTimersByTime(500);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);
		expect((appConvexMock.app_convex.mutation.mock.calls[0]![1] as MockPushUpdateArgs).expectedYjsLastSequenceId).toBe(
			"last_sequence_id",
		);

		await advanceTimersByTime(1000);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);

		provider.destroy();
	});

	test("drops a queued edit when the provider is destroyed before sync finishes", async () => {
		// The prepare action never answers, so sync never confirms the document.
		appConvexMock.app_convex.action.mockReturnValue(Promise.withResolvers().promise);
		appConvexMock.app_convex.mutation.mockResolvedValue({ _yay: { newSequence: 1 } });

		const provider = new files_yjs_Provider({
			membershipId: "membership_id" as files_yjs_Provider_Args["membershipId"],
			nodeId: "file_id" as files_yjs_Provider_Args["nodeId"],
			expectedYjsLastSequenceId: "last_sequence_id" as files_yjs_Provider_Args["expectedYjsLastSequenceId"],
			presenceStore: createPresenceStore(),
			editable: true,
		});
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", updates: [] });

		insertText(getRootDoc(provider), "not confirmed");
		provider.destroy();
		await advanceTimersByTime(1000);

		expect(appConvexMock.app_convex.mutation).not.toHaveBeenCalled();
	});

	test("does not count each rate-limit retry as a separate outgoing update", async () => {
		appConvexMock.app_convex.mutation
			.mockResolvedValueOnce({ _nay: { message: "Rate limit exceeded", name: "nay" } })
			.mockResolvedValueOnce({ _nay: { message: "Rate limit exceeded", name: "nay" } })
			.mockResolvedValueOnce({ _yay: { newSequence: 1 } });
		const { presenceStore, provider, rootDoc } = await createReadyProvider();

		insertText(rootDoc, "a");
		await advanceTimersByTime(500);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);
		const firstAttemptUpdate = getMutationUpdate(0);
		expect((appConvexMock.app_convex.mutation.mock.calls[0]![1] as MockPushUpdateArgs).expectedYjsLastSequenceId).toBe(
			"last_sequence_id",
		);
		expect(provider.getStatus()).toBe("synchronizing");

		await advanceTimersByTime(5000);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(2);
		expect(getMutationUpdate(1)).toBe(firstAttemptUpdate);

		await advanceTimersByTime(5000);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(3);
		expect(getMutationUpdate(2)).toBe(firstAttemptUpdate);
		expect(provider.getStatus()).toBe("synchronizing");

		emitLocalAck({
			sequence: 1,
			sessionId: presenceStore.localSessionId,
			update: getMutationUpdate(2),
		});
		expect(provider.getStatus()).toBe("synchronized");

		provider.destroy();
	});

	test("counts a sent edit as saved when a save deleted its update before the push answered", async () => {
		const pushResult = Promise.withResolvers<{ _yay: { newSequence: number } }>();
		appConvexMock.app_convex.mutation.mockReturnValue(pushResult.promise);
		const { provider, rootDoc } = await createReadyProvider();

		insertText(rootDoc, "a");
		await advanceTimersByTime(500);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);

		// The server saved the edit at sequence 1, then an API write at sequence 2 deleted that update.
		// Convex shows the query change before the push result.
		const savedDoc = new Y.Doc();
		Y.applyUpdate(savedDoc, Y.encodeStateAsUpdate(rootDoc));
		savedDoc.getText("content").insert(0, "API ");
		appConvexMock.app_convex.action.mockResolvedValue({
			snapshot: { sequence: 2 },
			snapshotUrl: "https://r2.test/current",
			yjsLastSequenceId: "last_sequence_id",
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(appConvexMock.files_u8_to_array_buffer(Y.encodeStateAsUpdate(savedDoc)))),
		);
		appConvexMock.emitIncrementalUpdates({ yjsLastSequenceId: "last_sequence_id", lastSequence: 2, updates: [] });
		await flushMicrotasks();
		expect(rootDoc.getText("content").toString()).toBe("API a");
		expect(provider.getStatus()).toBe("synchronizing");

		pushResult.resolve({ _yay: { newSequence: 1 } });
		await flushMicrotasks();
		expect(provider.getStatus()).toBe("synchronized");
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);

		provider.destroy();
		savedDoc.destroy();
	});

	test("keeps the batch and tells the user while a Move holds the file", async () => {
		const busy = { _nay: { message: "This item is being moved. Try again when the Move ends.", name: "move_busy" } };
		appConvexMock.app_convex.mutation
			.mockResolvedValueOnce(busy)
			.mockResolvedValueOnce(busy)
			.mockResolvedValueOnce({ _yay: { newSequence: 1 } });
		const { presenceStore, provider, rootDoc } = await createReadyProvider();
		const pushRefused = vi.fn();
		provider.on("pushRefused", pushRefused);

		insertText(rootDoc, "typed during a Move");
		await advanceTimersByTime(500);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);
		expect(provider.getStatus()).toBe("synchronizing");
		expect(pushRefused, "the user gets a sign that edits wait for a Move").toHaveBeenCalledWith("moving", false);
		expect(provider.pushRefusedReason).toBe("moving");

		await advanceTimersByTime(5000);
		await advanceTimersByTime(5000);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(3);
		expect(getMutationUpdate(2)).toBe(getMutationUpdate(0));
		expect(provider.pushRefusedReason).toBeNull();
		emitLocalAck({ sequence: 1, sessionId: presenceStore.localSessionId, update: getMutationUpdate(2) });
		expect(provider.getStatus()).toBe("synchronized");

		provider.destroy();
	});

	test("asks before the tab closes only while edits are unsent", async () => {
		const pushResult = Promise.withResolvers<{ _yay: { newSequence: number } }>();
		appConvexMock.app_convex.mutation.mockReturnValue(pushResult.promise);
		const { provider, rootDoc } = await createReadyProvider();
		const unload = () => {
			const event = new Event("beforeunload", { cancelable: true });
			window.dispatchEvent(event);
			return event.defaultPrevented;
		};

		expect(unload()).toBe(false);
		insertText(rootDoc, "not sent yet");
		expect(unload(), "unsent edits ask before the tab closes").toBe(true);
		await advanceTimersByTime(500);
		pushResult.resolve({ _yay: { newSequence: 1 } });
		await flushMicrotasks();
		expect(unload()).toBe(false);

		provider.destroy();
		insertText(rootDoc, "after destroy");
		expect(unload()).toBe(false);
	});

	test("keeps edits made during retry behind the failed head batch", async () => {
		appConvexMock.app_convex.mutation
			.mockResolvedValueOnce({ _nay: { message: "Rate limit exceeded", name: "nay" } })
			.mockResolvedValueOnce({ _yay: { newSequence: 1 } })
			.mockResolvedValueOnce({ _yay: { newSequence: 2 } });
		const { provider, rootDoc } = await createReadyProvider();

		insertText(rootDoc, "a");
		await advanceTimersByTime(500);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);
		const firstAttemptUpdate = getMutationUpdate(0);

		insertText(rootDoc, "b");
		await advanceTimersByTime(4999);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);

		await advanceTimersByTime(1);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(2);
		expect(getMutationUpdate(1)).toBe(firstAttemptUpdate);

		await advanceTimersByTime(499);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(2);

		await advanceTimersByTime(1);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(3);
		expect(getMutationUpdate(2)).not.toBe(firstAttemptUpdate);

		provider.destroy();
	});

	test("drops a queued batch after the editor becomes read-only and keeps the warning", async () => {
		appConvexMock.app_convex.mutation.mockResolvedValue({ _yay: { newSequence: 1 } });
		const { provider, rootDoc } = await createReadyProvider();
		const pushRefused = vi.fn();
		provider.on("pushRefused", pushRefused);

		insertText(rootDoc, "not saved");
		provider.dropPendingUpdatesForAccessChange({ editable: false, editBlockReason: "read_only" });

		expect(provider.pushRefusedReason).toBe("read_only");
		expect(pushRefused).toHaveBeenCalledWith("read_only", true);
		await advanceTimersByTime(500);
		expect(appConvexMock.app_convex.mutation).not.toHaveBeenCalled();

		provider.destroy();
		await flushMicrotasks();
		expect(appConvexMock.app_convex.mutation).not.toHaveBeenCalled();
	});

	test("reports permission when write access loss drops a queued batch", async () => {
		const { provider, rootDoc } = await createReadyProvider();
		const pushRefused = vi.fn();
		provider.on("pushRefused", pushRefused);

		insertText(rootDoc, "not saved");
		provider.dropPendingUpdatesForAccessChange({ editable: false, editBlockReason: "permission" });

		expect(provider.pushRefusedReason).toBe("permission");
		expect(pushRefused).toHaveBeenCalledWith("permission", true);

		provider.destroy();
	});

	test("drops an in-flight batch after the editor becomes read-only", async () => {
		const pushResult = Promise.withResolvers<{ _yay: { newSequence: number } }>();
		appConvexMock.app_convex.mutation.mockReturnValue(pushResult.promise);
		const { provider, rootDoc } = await createReadyProvider();

		insertText(rootDoc, "in flight");
		await advanceTimersByTime(500);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);

		provider.dropPendingUpdatesForAccessChange({ editable: false, editBlockReason: "read_only" });
		provider.destroy();
		pushResult.resolve({ _yay: { newSequence: 1 } });
		await flushMicrotasks();

		expect(provider.pushRefusedReason).toBe("read_only");
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);
	});

	// A batch refused in Trash must not be sent again after a Restore.
	test.each([
		{ name: "read_only", message: "This item is read-only." },
		{ name: "in_trash", message: '"a.md" is in Trash. Restore it first.' },
	] as const)("drops a $name batch and does not retry it after another local edit", async (nay) => {
		appConvexMock.app_convex.mutation.mockResolvedValue({ _nay: nay });
		const { provider, rootDoc } = await createReadyProvider();

		insertText(rootDoc, "not saved");
		await advanceTimersByTime(500);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);
		expect(provider.pushRefusedReason).toBe(nay.name);

		insertText(rootDoc, " still not saved");
		await advanceTimersByTime(500);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);

		provider.destroy();
		await flushMicrotasks();
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);
	});

	test("reports permission when the server refuses an edit after access is removed", async () => {
		appConvexMock.app_convex.mutation.mockResolvedValue({
			_nay: { message: "Permission denied", name: "nay" },
		});
		const { provider, rootDoc } = await createReadyProvider();
		const pushRefused = vi.fn();
		provider.on("pushRefused", pushRefused);

		insertText(rootDoc, "not saved");
		await advanceTimersByTime(500);

		expect(provider.pushRefusedReason).toBe("permission");
		expect(pushRefused).toHaveBeenCalledWith("permission", true);
		insertText(rootDoc, " still not saved");
		await advanceTimersByTime(500);
		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);

		provider.destroy();
	});

	test("does not queue local updates while the provider is read-only", async () => {
		const { provider, rootDoc } = await createReadyProvider({ editable: false });

		insertText(rootDoc, "not queued");
		await advanceTimersByTime(500);
		expect(appConvexMock.app_convex.mutation).not.toHaveBeenCalled();

		provider.destroy();
	});

	test("resyncs before sending a fresh edit after access changes", async () => {
		appConvexMock.app_convex.mutation.mockResolvedValue({ _yay: { newSequence: 1 } });
		const oldProvider = await createReadyProvider();

		insertText(oldProvider.rootDoc, "old edit");
		oldProvider.provider.dropPendingUpdatesForAccessChange({ editable: true, editBlockReason: null });
		oldProvider.provider.destroy();

		const freshProvider = await createReadyProvider();
		expect(appConvexMock.app_convex.action).toHaveBeenCalledTimes(2);
		insertText(freshProvider.rootDoc, "fresh edit");
		await advanceTimersByTime(500);

		expect(appConvexMock.app_convex.mutation).toHaveBeenCalledTimes(1);

		freshProvider.provider.destroy();
	});
});

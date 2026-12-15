// Adapted from `references-submodules/liveblocks/packages/liveblocks-yjs/src/provider.ts`. The Liveblocks Room backend was
// replaced with Convex, so this is app code now. Keep it comparable to upstream when porting fixes.

import { DerivedSignal, type IYjsProvider, type YjsSyncStatus } from "@liveblocks/core";
import { ObservableV2 } from "lib0/observable";
import { Doc } from "yjs";
import { PermanentUserData, mergeUpdates } from "yjs";

import { files_yjs_Awareness } from "@/lib/files-yjs-awareness.ts";
import { files_yjs_DocHandler } from "@/lib/files-yjs-doc.ts";
import { files_yjs_fetch_snapshot, files_yjs_take_preloaded_snapshot } from "@/lib/files-yjs-snapshot.ts";
import {
	app_convex,
	app_convex_api,
	type app_convex_FunctionReturnType,
	type app_convex_Id,
	type app_convex_Watch,
} from "@/lib/app-convex-client.ts";
import type { files_PresenceStore } from "@/lib/files.ts";
import { files_u8_to_array_buffer, files_yjs_doc_is_diff_update_empty } from "../../shared/files.ts";
import { files_yjs_COMPACTION_RETRY_MESSAGE } from "../../shared/files-yjs.ts";

type StreamStateKey = "__root" | (string & {});

function files_convex_stream_key(guid: string | undefined): StreamStateKey {
	return guid ?? "__root";
}

type FilesConvexIncrementalUpdates = NonNullable<
	app_convex_FunctionReturnType<typeof app_convex_api.files_yjs_load.yjs_get_incremental_updates>
>;

export type files_yjs_EditBlockReason = "read_only" | "permission" | "in_trash";
export type files_yjs_PushRefusalReason = files_yjs_EditBlockReason | "moving" | "other";

type FilesConvexYjsStream_Args = {
	nodeId: app_convex_Id<"files_nodes">;
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	/**
	 * The document the caller saw on the node. The stream refuses any other document and
	 * stops, so the hook can build a new provider for the new id.
	 */
	expectedYjsLastSequenceId: app_convex_Id<"files_yjs_docs_last_sequences">;
	presenceStore: files_PresenceStore;
	onRemoteUpdate: (update: Uint8Array) => void;
	onOutgoingUpdateAcked: () => void;
	onOutgoingUpdateSent: () => void;
	onSync: (currentStateUpdate: Uint8Array) => void;
	onLoadFailedChange: (failed: boolean) => void;
	onPushRefusedChange: (reason: files_yjs_PushRefusalReason | null, persistent?: boolean) => void;
	onBeforeDrop: (reason: files_yjs_PushRefusalReason) => void;
};

type FilesConvexYjsOutgoingBatch = {
	update: Uint8Array;
	sealed: boolean;
	dropped: boolean;
};

class FilesConvexYjsStream {
	args: FilesConvexYjsStream_Args;
	state: {
		syncing: boolean;
		ready: boolean;
		appliedSeq: number;
		incrementalUpdates: FilesConvexIncrementalUpdates | null;
	};

	private onRemoteUpdate: FilesConvexYjsStream_Args["onRemoteUpdate"];
	private onOutgoingUpdateAcked: FilesConvexYjsStream_Args["onOutgoingUpdateAcked"];
	private onOutgoingUpdateSent: FilesConvexYjsStream_Args["onOutgoingUpdateSent"];
	private onSync: FilesConvexYjsStream_Args["onSync"];
	private onLoadFailedChange: FilesConvexYjsStream_Args["onLoadFailedChange"];
	private onPushRefusedChange: FilesConvexYjsStream_Args["onPushRefusedChange"];
	private onBeforeDrop: FilesConvexYjsStream_Args["onBeforeDrop"];

	private watcher: app_convex_Watch<
		app_convex_FunctionReturnType<typeof app_convex_api.files_yjs_load.yjs_get_incremental_updates>
	>;
	private unsubscribe: () => void;
	private disposed = false;
	private snapshotPreload: ReturnType<typeof files_yjs_take_preloaded_snapshot>;

	private pendingOutgoingBatches: FilesConvexYjsOutgoingBatch[] = [];
	private outgoingUpdatesDebounceTimer: ReturnType<typeof setTimeout> | null = null;
	private outgoingUpdateInFlight = false;
	// Sequences of sent batches the server accepted, until this document has applied them.
	private acceptedSequences: number[] = [];

	// Resolve only when the subscription shows the expected document. Sync waits on this, so
	// it never joins the snapshot with updates from another document.
	private expectedLineageUpdatesReceived = Promise.withResolvers<void>();

	constructor(args: FilesConvexYjsStream_Args) {
		this.args = args;
		this.snapshotPreload = files_yjs_take_preloaded_snapshot(args);
		this.state = {
			syncing: false,
			ready: false,
			appliedSeq: 0,
			incrementalUpdates: null,
		};

		this.onRemoteUpdate = args.onRemoteUpdate;
		this.onOutgoingUpdateAcked = args.onOutgoingUpdateAcked;
		this.onOutgoingUpdateSent = args.onOutgoingUpdateSent;
		this.onSync = args.onSync;
		this.onLoadFailedChange = args.onLoadFailedChange;
		this.onPushRefusedChange = args.onPushRefusedChange;
		this.onBeforeDrop = args.onBeforeDrop;

		this.watcher = app_convex.watchQuery(app_convex_api.files_yjs_load.yjs_get_incremental_updates, {
			membershipId: args.membershipId,
			nodeId: args.nodeId,
		});

		const handleWatcherUpdate = () => {
			if (this.disposed) return;
			const updateData = this.watcher.localQueryResult();
			if (!updateData) return;
			this.state.incrementalUpdates = updateData;
			if (updateData.yjsLastSequenceId === this.args.expectedYjsLastSequenceId) {
				this.expectedLineageUpdatesReceived.resolve();
			}
			this.handleIncrementalUpdates(updateData);
		};
		this.unsubscribe = this.watcher.onUpdate(handleWatcherUpdate);
		// `onUpdate` runs only for later changes. The files route can load this query before the
		// editor mounts, so read the answer that is already here too.
		handleWatcherUpdate();
	}

	private handleIncrementalUpdates(incrementalUpdates: FilesConvexIncrementalUpdates) {
		if (this.disposed) return;
		if (!this.state.ready || this.state.syncing) return;
		// A different lineage means someone turned collaboration off and on again. That built a new
		// document that starts at sequence zero. Its updates must not touch this Y.Doc. The hook
		// replaces this provider as soon as the node shows the new id.
		if (incrementalUpdates.yjsLastSequenceId !== this.args.expectedYjsLastSequenceId) return;

		let appliedSeq = this.state.appliedSeq;

		// Loop through updates in ascending order. The BE returns them in descending order.
		for (let i = incrementalUpdates.updates.length - 1; i >= 0; i--) {
			const updatePacket = incrementalUpdates.updates[i];

			if (!updatePacket || updatePacket.sequence <= appliedSeq) continue;

			// Apply only the next sequence. A save deletes the updates its snapshot covers, so this
			// document may have missed some. Then stop here and load the snapshot below.
			if (updatePacket.sequence !== appliedSeq + 1) break;

			// Only USER_EDIT with matching sessionId are treated as local (already applied).
			// All other origins (USER_SNAPSHOT_RESTORE, USER_AI_EDIT, or USER_EDIT with different sessionId)
			// are treated as remote changes and applied to the document.
			const isLocalEdit =
				updatePacket.origin.type === "USER_EDIT" &&
				updatePacket.origin.sessionId === this.args.presenceStore.localSessionId;

			if (!isLocalEdit) {
				this.onRemoteUpdate(new Uint8Array(updatePacket.update));
			}

			appliedSeq = updatePacket.sequence;
		}

		this.state.appliedSeq = appliedSeq;
		this.ackAppliedSequences();

		// Some updates are missing. Merge the saved snapshot into this document. It keeps local
		// edits, both queued and sent ones.
		if (appliedSeq < incrementalUpdates.lastSequence) {
			void this.sync();
		}
	}

	// Count a sent batch as saved once the server accepted it and this document has every update
	// up to its sequence. Do not wait for its own update packet: a save can delete it first.
	private ackAppliedSequences() {
		this.acceptedSequences = this.acceptedSequences.filter((sequence) => {
			if (sequence > this.state.appliedSeq) return true;
			this.onOutgoingUpdateAcked();
			return false;
		});
	}

	enqueueUpdate(update: Uint8Array) {
		if (this.disposed) return;
		if (files_yjs_doc_is_diff_update_empty(update)) return;

		// Merge quick edits into one unsent batch. Keep a sent batch fixed so each
		// retry sends the same Yjs update.
		const tailBatch = this.pendingOutgoingBatches.at(-1);
		if (tailBatch && !tailBatch.sealed) {
			tailBatch.update = mergeUpdates([tailBatch.update, update]);
		} else {
			this.pendingOutgoingBatches.push({
				update,
				sealed: false,
				dropped: false,
			});
		}

		// Let the active pump own retries and follow-up batches. Enqueueing during
		// an in-flight send should only append to the queue.
		if (this.outgoingUpdateInFlight) return;

		const flushUpdates = () => {
			this.outgoingUpdatesDebounceTimer = null;
			this.outgoingUpdateInFlight = true;

			void Promise.try(async () => {
				while (!this.disposed && this.pendingOutgoingBatches.length > 0) {
					// Wait until sync confirms this document on the server. Never send queued edits
					// before that, because turning collaboration off and on creates a different
					// document at sequence zero.
					if (!this.state.ready) {
						await new Promise((resolve) => setTimeout(resolve, 500));
						continue;
					}
					// Stop adding edits to this batch before sending it. New edits go into a new
					// batch. A retry sends this same batch again.
					const outgoingBatch = this.pendingOutgoingBatches[0];
					if (!outgoingBatch) continue;
					outgoingBatch.sealed = true;
					if (files_yjs_doc_is_diff_update_empty(outgoingBatch.update)) {
						this.pendingOutgoingBatches.shift();
						continue;
					}

					// Keep the sent batch at the head of the queue until Convex accepts it.
					// Notify sync status once for this batch; retries must not create extra
					// pending ack counts because Convex will only ack the accepted write.
					this.onOutgoingUpdateSent();

					// Retry this same sealed Yjs batch until it persists. Later Yjs updates
					// may depend on earlier structs, so newer edits must not overtake it.
					let compactionRetryCount = 0;
					while (!this.disposed) {
						try {
							const result = await app_convex.mutation(app_convex_api.files_nodes.yjs_push_update, {
								membershipId: this.args.membershipId,
								nodeId: this.args.nodeId,
								update: files_u8_to_array_buffer(outgoingBatch.update),
								sessionId: this.args.presenceStore.localSessionId,
								expectedYjsLastSequenceId: this.args.expectedYjsLastSequenceId,
							});

							// Access may change while this request runs. Ignore the result if that change
							// already dropped this batch. The result must not remove a newer batch.
							if (outgoingBatch.dropped) {
								break;
							}

							if (result._nay) {
								console.warn("[FilesConvexYjsStream] yjs_push_update failed", result._nay);

								// Access refusals are final. Keep text before dropping the queued edits.
								// Do not replay them after access returns, or after a Restore from Trash.
								if (
									result._nay.name === "read_only" ||
									result._nay.name === "in_trash" ||
									result._nay.message === "Permission denied"
								) {
									const reason =
										result._nay.name === "read_only" || result._nay.name === "in_trash"
											? result._nay.name
											: "permission";
									this.onBeforeDrop(reason);
									this.dropPendingUpdates();
									this.onPushRefusedChange(reason, true);
									break;
								}

								// A Move holds this file until it ends. Keep this batch, say why it waits, and retry every 5 seconds.
								// The next accepted push clears the message.
								if (result._nay.name === "move_busy") {
									this.onPushRefusedChange("moving");
									await new Promise((resolve) => setTimeout(resolve, 5000));
									continue;
								}

								// A rate limit is temporary. Keep retrying every 5 seconds.
								// Do not show the final warning for this case.
								if (result._nay.message === "Rate limit exceeded") {
									await new Promise((resolve) => setTimeout(resolve, 5000));
									continue;
								}

								// Compaction means the server is joining old Yjs updates to free space.
								// Retry 5 times. Wait 5 seconds between tries. Show the warning if the
								// server refuses the sixth request.
								if (result._nay.message === files_yjs_COMPACTION_RETRY_MESSAGE && compactionRetryCount < 5) {
									compactionRetryCount += 1;
									await new Promise((resolve) => setTimeout(resolve, 5000));
									continue;
								}

								// Show the warning for other final refusals.
								// Keep this batch. A later edit can try it again.
								this.onPushRefusedChange("other");
								return;
							}

							const batchIndex = this.pendingOutgoingBatches.indexOf(outgoingBatch);
							if (batchIndex !== -1) {
								this.pendingOutgoingBatches.splice(batchIndex, 1);
							}
							this.acceptedSequences.push(result._yay.newSequence);
							this.ackAppliedSequences();
							this.onPushRefusedChange(null);
							break;
						} catch (err) {
							if (outgoingBatch.dropped) {
								break;
							}

							console.warn("[FilesConvexYjsStream] yjs_push_update errored", err);
							// A network error may be temporary. Keep retrying every 5 seconds.
							// Do not show the final warning for this case.
							await new Promise((resolve) => setTimeout(resolve, 5000));
							continue;
						}
					}

					if (this.pendingOutgoingBatches.length > 0) {
						// Preserve the normal debounce cadence before sealing edits that
						// accumulated while the previous batch was in flight.
						await new Promise((resolve) => setTimeout(resolve, 500));
					}
				}
			})
				.catch((err: unknown) => {
					console.warn("[FilesConvexYjsStream] outgoing_updates_loop errored", err);
				})
				.finally(() => {
					this.outgoingUpdateInFlight = false;
				});
		};

		if (this.outgoingUpdatesDebounceTimer) {
			clearTimeout(this.outgoingUpdatesDebounceTimer);
		}
		// Reset the timer while idle so this stays a real debounce, not a throttle.
		this.outgoingUpdatesDebounceTimer = setTimeout(flushUpdates, 500);
	}

	hasPendingUpdates() {
		return this.pendingOutgoingBatches.length > 0;
	}

	dropPendingUpdates() {
		const dropped = this.pendingOutgoingBatches.length > 0;

		// Mark each batch before clearing the queue. An active request still holds
		// its batch and may finish later.
		for (const batch of this.pendingOutgoingBatches) {
			batch.dropped = true;
		}
		this.pendingOutgoingBatches = [];

		// Stop the scheduled send because the queue is now empty.
		if (this.pendingOutgoingBatches.length === 0 && this.outgoingUpdatesDebounceTimer) {
			clearTimeout(this.outgoingUpdatesDebounceTimer);
			this.outgoingUpdatesDebounceTimer = null;
		}

		return dropped;
	}

	async sync() {
		if (this.disposed) return;
		if (this.state.syncing) return;

		this.state.syncing = true;

		let iteration = 0;

		try {
			do {
				iteration++;
				// After 10 straight failures, tell the UI the document is not loading, then keep
				// retrying more slowly. The old code gave up here, and a tab that was open during
				// a short storage outage stayed on an empty document forever with no message.
				if (iteration === 11) {
					console.error("[FilesConvexYjsStream.sync] yjs sync failed after 10 retries", {
						membershipId: this.args.membershipId,
						nodeId: this.args.nodeId,
					});
					this.onLoadFailedChange(true);
				}
				const retryDelayMs = iteration > 10 ? 5000 : 500;
				const preload = iteration === 1 ? this.snapshotPreload : null;

				let result: app_convex_FunctionReturnType<
					typeof app_convex_api.files_yjs_load.yjs_prepare_doc_last_snapshot
				> | null = null;

				try {
					[result] = await Promise.all([
						preload?.snapshot ??
							app_convex.action(app_convex_api.files_yjs_load.yjs_prepare_doc_last_snapshot, {
								membershipId: this.args.membershipId,
								nodeId: this.args.nodeId,
							}),
						this.expectedLineageUpdatesReceived.promise,
					]);
				} catch (err) {
					if (this.disposed) break;
					console.warn("[FilesConvexYjsStream.sync] snapshot query failed, retrying", err);
					// Backoff a bit before retrying to avoid hot-looping on transient errors.
					await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
					continue;
				}

				// A preload can be older than the access this editor opened with. For example, the page
				// loaded while the user had no access, and access came back later. So ask once more.
				if (!result && preload) {
					preload.abortController.abort();
					this.snapshotPreload = null;
					continue;
				}
				// A fresh null answer is not retryable: the node is gone or this user lost read access.
				if (!result) {
					console.error("[FilesConvexYjsStream.sync] fetch_doc returned null");
					this.onLoadFailedChange(true);
					break;
				}

				if (this.disposed) break;
				if (result.yjsLastSequenceId !== this.args.expectedYjsLastSequenceId) {
					if (preload) {
						// An early read can have the old id. Ask again for this provider's current id.
						preload.abortController.abort();
						this.snapshotPreload = null;
						continue;
					}
					// The file changed again. Let the hook replace the provider without a load banner.
					break;
				}

				let resultSnapshotUpdate: ArrayBuffer;
				let preloadLastSequence:
					| app_convex_FunctionReturnType<typeof app_convex_api.files_yjs_load.get_file_last_yjs_sequence>
					| undefined;
				try {
					if (!result.snapshotUrl) {
						throw new Error("Yjs snapshot URL is not set");
					}

					const snapshotUpdate = preload ? await preload.update : await files_yjs_fetch_snapshot(result.snapshotUrl);
					if (!snapshotUpdate) throw new Error("Yjs snapshot bytes are not set");
					resultSnapshotUpdate = snapshotUpdate;
					if (this.disposed) break;
					// Materialization can delete updates without changing the document id. Reuse the
					// route's current sequence query before trusting an earlier snapshot.
					if (preload) {
						preloadLastSequence = await app_convex.query(app_convex_api.files_yjs_load.get_file_last_yjs_sequence, {
							membershipId: this.args.membershipId,
							nodeId: this.args.nodeId,
						});
					}
				} catch (err) {
					if (this.disposed) break;
					console.warn("[FilesConvexYjsStream.sync] snapshot fetch failed, retrying", err);
					// Backoff a bit before retrying to avoid hot-looping on transient R2 errors.
					await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
					continue;
				}

				if (this.disposed) break;
				if (preloadLastSequence === null) {
					this.onLoadFailedChange(true);
					break;
				}
				if (preloadLastSequence && preloadLastSequence.yjsLastSequenceId !== this.args.expectedYjsLastSequenceId) {
					break;
				}
				// The snapshot comes from an action and the updates from a query, so a newer lineage
				// can show up here after the expected one was already seen. That means the file
				// changed again. Stop and let the hook create a new provider, for the same reason as
				// above.
				const incrementalUpdates = this.state.incrementalUpdates;
				if (incrementalUpdates?.yjsLastSequenceId !== result.yjsLastSequenceId) {
					break;
				}

				const snapshotUpdate = new Uint8Array(resultSnapshotUpdate);

				let lastSequence = result.snapshot.sequence;
				let updatesAfterSnapshot;
				let missingUpdates = false;

				if (incrementalUpdates.updates.length) {
					updatesAfterSnapshot = [] as Uint8Array[];

					// Loop through updates in ascending order. The BE returns them in descending order.
					for (let i = incrementalUpdates.updates.length - 1; i >= 0; i--) {
						const updateData = incrementalUpdates.updates[i];
						if (!updateData) continue;

						if (updateData.sequence <= lastSequence) {
							continue;
						}
						// The query reads from its own snapshot. A save between the snapshot action and
						// the query can leave a gap after this older snapshot, so load the snapshot again.
						if (updateData.sequence !== lastSequence + 1) {
							missingUpdates = true;
							break;
						}

						// Only USER_EDIT with matching sessionId are treated as local (already applied).
						// All other origins (USER_SNAPSHOT_RESTORE, USER_AI_EDIT, or USER_EDIT with different sessionId)
						// are treated as remote changes and applied to the document.
						const isLocalEdit =
							updateData.origin.type === "USER_EDIT" &&
							updateData.origin.sessionId === this.args.presenceStore.localSessionId;

						lastSequence = updateData.sequence;

						// Only skip local edits AFTER we've hydrated at least once.
						// On the first sync of a fresh provider, the doc has NOT applied them yet.
						if (this.state.ready && isLocalEdit) continue;

						updatesAfterSnapshot.push(new Uint8Array(updateData.update));
					}
				}
				if (preloadLastSequence && (missingUpdates || lastSequence < preloadLastSequence.lastSequence)) {
					preload?.abortController.abort();
					this.snapshotPreload = null;
					continue;
				}
				if (missingUpdates || lastSequence < incrementalUpdates.lastSequence) {
					await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
					continue;
				}

				const currentStateUpdate = updatesAfterSnapshot
					? mergeUpdates([snapshotUpdate, ...updatesAfterSnapshot])
					: snapshotUpdate;

				// `onSync()` applies `currentStateUpdate` to the Yjs doc synchronously.
				// There is no possible interleaving *inside* that apply step.
				// The only interleaving point is earlier in this `sync()` at `await`s: the query watcher
				// may update `this.state.incrementalUpdates` while we are awaiting the snapshot/query.

				// A ready document is catching up after a gap. Merge the snapshot like any remote update.
				// `onSync()` would reset the count of sent edits and send this document's diff again.
				if (this.state.ready) {
					this.onRemoteUpdate(currentStateUpdate);
				} else {
					this.onSync(currentStateUpdate);
				}
				this.state.ready = true;
				this.state.appliedSeq = lastSequence;
				this.ackAppliedSequences();
				this.onLoadFailedChange(false);
				this.snapshotPreload = null;

				break;
			} while (true);
		} finally {
			this.snapshotPreload?.abortController.abort();
			this.snapshotPreload = null;
			this.state.syncing = false;
		}
	}

	dispose() {
		if (this.disposed) return;
		this.disposed = true;
		this.snapshotPreload?.abortController.abort();
		this.snapshotPreload = null;
		if (this.outgoingUpdatesDebounceTimer) {
			clearTimeout(this.outgoingUpdatesDebounceTimer);
			this.outgoingUpdatesDebounceTimer = null;
		}

		// Try to send every queued batch once before the editor closes. This protects
		// the user's last keystrokes. A batch may already be in flight, but Yjs can
		// apply the same update twice without changing the document twice.
		for (const batch of this.pendingOutgoingBatches) {
			batch.sealed = true;
			// If sync never finished, this stream never confirmed its document on the server. Do not
			// guess. Edits queued before that point are dropped here.
			if (!batch.dropped && this.state.ready && !files_yjs_doc_is_diff_update_empty(batch.update)) {
				app_convex
					.mutation(app_convex_api.files_nodes.yjs_push_update, {
						membershipId: this.args.membershipId,
						nodeId: this.args.nodeId,
						update: files_u8_to_array_buffer(batch.update),
						sessionId: this.args.presenceStore.localSessionId,
						expectedYjsLastSequenceId: this.args.expectedYjsLastSequenceId,
					})
					.then((result) => {
						if (result._nay) {
							console.warn("[FilesConvexYjsStream] final yjs_push_update failed", result._nay);
						}
					})
					.catch((err: unknown) => {
						console.warn("[FilesConvexYjsStream] final yjs_push_update errored", err);
					});
			}
		}

		this.outgoingUpdateInFlight = false;
		this.pendingOutgoingBatches = [];
		this.unsubscribe();
	}
}

export type files_yjs_Provider_Args = {
	nodeId: app_convex_Id<"files_nodes">;
	/**
	 * The document the caller saw on the node. The stream refuses any other document and
	 * stops, so the hook can build a new provider for the new id.
	 */
	expectedYjsLastSequenceId: app_convex_Id<"files_yjs_docs_last_sequences">;
	enablePermanentUserData?: boolean;
	presenceStore: files_PresenceStore;
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	/** Set this to false to keep sync active without collecting local edits. */
	editable: boolean;
	/**
	 * Capture local text synchronously while this provider still owns its document.
	 */
	onBeforeDrop?: (doc: Doc, reason: files_yjs_PushRefusalReason) => void;
};

/** `sync` and `status` are required by `IYjsProvider`; `synced` is the Yjs-style alias. */
type files_yjs_Provider_Events = {
	sync: (synced: boolean) => void;
	synced: (synced: boolean) => void;
	status: (status: YjsSyncStatus) => void;
	/** Fires with true when the initial document load keeps failing, and false once a load succeeds. */
	loadFailed: (failed: boolean) => void;
	/**
	 * `reason` tells the UI why the edit failed. `persistent` keeps the warning
	 * after the hook creates a new provider.
	 */
	pushRefused: (reason: files_yjs_PushRefusalReason | null, persistent?: boolean) => void;
};

export class files_yjs_Provider extends ObservableV2<files_yjs_Provider_Events> implements IYjsProvider {
	args: files_yjs_Provider_Args;

	private readonly rootDoc: Doc;
	private isPaused = false;

	private readonly unsubscribers: Array<() => void> = [];

	public readonly awareness: files_yjs_Awareness;

	public readonly rootDocHandler: files_yjs_DocHandler;

	/** True while the initial document load keeps failing; read it before the event fires. */
	public loadFailed = false;

	/** Read this before the event fires to learn why the latest push failed. */
	public pushRefusedReason: files_yjs_PushRefusalReason | null = null;
	// Keep an access warning even if an older request succeeds later.
	private persistentPushRefusalReason: files_yjs_PushRefusalReason | null = null;

	private readonly syncStatusΣ: DerivedSignal<YjsSyncStatus>;

	public readonly permanentUserData?: PermanentUserData;

	private readonly convexStreams = new Map<StreamStateKey, FilesConvexYjsStream>();

	constructor(args: files_yjs_Provider_Args) {
		super();
		this.args = args;
		this.rootDoc = new Doc();

		this.rootDocHandler = new files_yjs_DocHandler({
			doc: this.rootDoc,
			isRoot: true,
			updateDoc: this.updateDoc,
			fetchDoc: this.fetchDoc,
		});

		if (this.args.enablePermanentUserData) {
			this.permanentUserData = new PermanentUserData(this.rootDoc);
		}

		// Construct Convex-backed awareness
		if (!this.args.presenceStore) {
			throw new Error("convexPresenceConfig is required for files_yjs_Provider");
		}

		this.awareness = new files_yjs_Awareness(this.rootDoc, this.args.presenceStore);

		// different consumers listen to sync and synced
		this.rootDocHandler.on("synced", () => {
			const state = this.rootDocHandler.synced;

			this.emit("synced", [state]);
			this.emit("sync", [state]);
		});
		this.syncDoc();

		if (this.args.presenceStore) {
			this.ensureConvexStream({
				yDocHandler: this.rootDocHandler,
				presenceStore: this.args.presenceStore,
			});
		}

		this.syncStatusΣ = DerivedSignal.from(() => {
			return this.rootDocHandler.experimental_getSyncStatus();
		});

		this.emit("status", [this.getStatus()]);

		this.unsubscribers.push(
			this.syncStatusΣ.subscribe(() => {
				this.emit("status", [this.getStatus()]);
			}),
		);

		// Unsent edits live only in memory. Ask before the tab closes while any are waiting, for example during a Move.
		const handleBeforeUnload = (event: BeforeUnloadEvent) => {
			if ([...this.convexStreams.values()].some((stream) => stream.hasPendingUpdates())) event.preventDefault();
		};
		window.addEventListener("beforeunload", handleBeforeUnload);
		this.unsubscribers.push(() => window.removeEventListener("beforeunload", handleBeforeUnload));
	}

	private updateDoc = (update: Uint8Array) => {
		// Keep receiving saved changes in read-only mode. Do not queue local edits.
		if (!this.args.editable || this.isPaused) return;
		if (update.byteLength === 0) return;

		const stream = this.ensureConvexStream({
			yDocHandler: this.rootDocHandler,
			presenceStore: this.args.presenceStore,
		});
		stream.enqueueUpdate(update);
	};

	private fetchDoc = () => {
		const stream = this.ensureConvexStream({
			yDocHandler: this.rootDocHandler,
			presenceStore: this.args.presenceStore,
		});
		stream.sync();
	};

	private ensureConvexStream(args: {
		yDocHandler: files_yjs_DocHandler;
		presenceStore: files_PresenceStore;
		guid?: string;
	}) {
		const key = files_convex_stream_key(args.guid);
		let stream = this.convexStreams.get(key);
		if (stream) {
			return stream;
		}

		stream = new FilesConvexYjsStream({
			nodeId: this.args.nodeId,
			membershipId: this.args.membershipId,
			expectedYjsLastSequenceId: this.args.expectedYjsLastSequenceId,
			presenceStore: args.presenceStore,
			onBeforeDrop: (reason) => this.args.onBeforeDrop?.(this.rootDoc, reason),
			onRemoteUpdate: (update) => {
				args.yDocHandler.handleServerUpdate({ update });
			},
			onOutgoingUpdateAcked: () => {
				args.yDocHandler.notifyOutgoingUpdateAcked();
			},
			onOutgoingUpdateSent: () => {
				args.yDocHandler.notifyOutgoingUpdateSent();
			},
			onSync: (currentStateUpdate) => {
				args.yDocHandler.handleDocSync({
					currentStateUpdate,
					canWrite: this.args.editable,
				});
			},
			onLoadFailedChange: (failed) => {
				if (failed === this.loadFailed) return;
				this.loadFailed = failed;
				this.emit("loadFailed", [failed]);
			},
			onPushRefusedChange: (reason, persistent = false) => {
				const wasPersistent = this.persistentPushRefusalReason !== null;

				// Stop this provider after an access error. The hook will replace its Y.Doc with a clean one.
				if (persistent && reason) {
					this.persistentPushRefusalReason = reason;
					this.args.editable = false;
				}

				// Keep the warning when an older request succeeds after access changed.
				if (!reason && this.persistentPushRefusalReason) {
					return;
				}

				const nextReason = this.persistentPushRefusalReason ?? reason;
				if (nextReason === this.pushRefusedReason) {
					if (persistent && !wasPersistent && nextReason) {
						this.emit("pushRefused", [nextReason, true]);
					}
					return;
				}

				this.pushRefusedReason = nextReason;
				this.emit("pushRefused", [nextReason, persistent]);
			},
		});

		this.convexStreams.set(key, stream);

		this.unsubscribers.push(() => {
			stream.dispose();
		});

		return stream;
	}

	/**
	 * Drop unsaved edits when the file lock or write permission changes.
	 * A Yjs sync adds saved changes. It cannot remove local edits already in this Y.Doc.
	 * Let the hook create a new Y.Doc and load the saved content again.
	 */
	public dropPendingUpdatesForAccessChange(args: {
		editable: boolean;
		editBlockReason: files_yjs_EditBlockReason | null;
	}) {
		this.args.editable = args.editable;

		if ([...this.convexStreams.values()].some((stream) => stream.hasPendingUpdates())) {
			this.args.onBeforeDrop?.(this.rootDoc, args.editBlockReason ?? "other");
		}
		let dropped = false;
		for (const stream of this.convexStreams.values()) {
			dropped = stream.dropPendingUpdates() || dropped;
		}

		// Tell the user that these local edits were not saved.
		if (dropped) {
			const reason = args.editBlockReason ?? "other";
			this.persistentPushRefusalReason = reason;
			this.pushRefusedReason = reason;
			this.emit("pushRefused", [reason, true]);
		}
	}

	// attempt to load a subdoc of a given guid
	public loadSubdoc = (guid: string): boolean => {
		for (const subdoc of this.rootDoc.subdocs) {
			if (subdoc.guid === guid) {
				subdoc.load();
				return true;
			}
		}
		// should we throw instead?
		return false;
	};

	private syncDoc = () => {
		this.rootDocHandler.syncDoc();
	};

	// The sync'd property is required by some provider implementations
	get synced(): boolean {
		return this.rootDocHandler.synced;
	}

	async pause(): Promise<void> {
		this.isPaused = true;
	}

	unpause(): void {
		this.isPaused = false;
		this.rootDocHandler.syncDoc();
	}

	public getStatus(): YjsSyncStatus {
		return this.syncStatusΣ.get();
	}

	destroy(): void {
		if ([...this.convexStreams.values()].some((stream) => stream.hasPendingUpdates())) {
			this.args.onBeforeDrop?.(this.rootDoc, "other");
		}
		this.unsubscribers.forEach((unsub) => unsub());
		this.awareness.destroy();
		this.rootDocHandler.destroy();
		super.destroy();
	}

	getYDoc(): Doc {
		return this.rootDoc;
	}

	// Some provider implementations expect to be able to call connect/disconnect, implement as noop
	disconnect(): void {
		// This is a noop for liveblocks as connections are managed by the room
	}

	connect(): void {
		// This is a noop for liveblocks as connections are managed by the room
	}
}

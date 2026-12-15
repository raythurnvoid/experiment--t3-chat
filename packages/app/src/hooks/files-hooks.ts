import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
	files_yjs_Provider,
	type files_yjs_EditBlockReason,
	type files_yjs_PushRefusalReason,
} from "@/lib/files-yjs-provider.ts";
import { app_qa_register_files_yjs_provider } from "@/lib/app-qa.ts";
import { files_unsaved_text_capture } from "@/lib/files-unsaved-text.ts";
import { files_yjs_doc_get_text } from "../../shared/files-tiptap.ts";
import type { files_YjsRootKind } from "../../shared/files.ts";
import type { files_PresenceStore } from "@/lib/files.ts";
import type { app_convex_Id } from "../lib/app-convex-client.ts";

export type useFilesYjs_Props = {
	nodeId: app_convex_Id<"files_nodes">;
	yjsLastSequenceId: app_convex_Id<"files_yjs_docs_last_sequences">;
	membershipId: app_convex_Id<"organizations_workspaces_users">;
	presenceStore: files_PresenceStore;
	editable: boolean;
	editBlockReason: files_yjs_EditBlockReason | null;
	userId: string;
	rootKind: files_YjsRootKind;
};

export function useFilesYjs(props: useFilesYjs_Props) {
	const { nodeId, yjsLastSequenceId, membershipId, presenceStore, editable, editBlockReason, userId, rootKind } = props;

	const [yjsProvider, setYjsProvider] = useState<files_yjs_Provider | undefined>(undefined);
	const [providerNodeId, setProviderNodeId] = useState<app_convex_Id<"files_nodes"> | undefined>(undefined);
	const [syncStatus, setSyncStatus] = useState<ReturnType<files_yjs_Provider["getStatus"]>>("loading");
	const [syncChanged, setSyncChanged] = useState(false);
	const [loadFailed, setLoadFailed] = useState(false);
	const [pushRefusedReason, setPushRefusedReason] = useState<files_yjs_PushRefusalReason | null>(null);
	const lastStatusRef = useRef<ReturnType<files_yjs_Provider["getStatus"]>>("loading");

	// Keep a save warning while this file gets a new provider.
	const persistentPushRefusalReasonRef = useRef<files_yjs_PushRefusalReason | null>(null);

	// This cleanup closes the provider created by the previous effect.
	// Read the latest access before deciding whether to drop its edits.
	const getLatestAccess = useEffectEvent(() => ({ nodeId, editable, editBlockReason }));

	useEffect(() => {
		// The warning belongs to one file. Do not show it after opening another file.
		persistentPushRefusalReasonRef.current = null;
		setPushRefusedReason(null);
	}, [nodeId]);

	// Create a new Y.Doc when access changes. A Yjs sync cannot remove unsaved
	// edits from the current Y.Doc.
	useEffect(() => {
		setYjsProvider(undefined);
		setProviderNodeId(undefined);
		setSyncStatus("loading");
		setSyncChanged(false);
		lastStatusRef.current = "loading";

		const yjsProvider = new files_yjs_Provider({
			nodeId: nodeId,
			expectedYjsLastSequenceId: yjsLastSequenceId,
			membershipId: membershipId,
			presenceStore: presenceStore,
			editable,
			onBeforeDrop: (doc, reason) => {
				const text = files_yjs_doc_get_text({ yjsDoc: doc, rootKind });
				if (text._nay) {
					throw new Error("Could not keep the unsaved text before closing its document");
				}
				files_unsaved_text_capture({
					userId,
					membershipId,
					target: { kind: "saved", id: nodeId },
					documentId: `${yjsLastSequenceId}:${doc.guid}`,
					rootKind,
					text: text._yay,
					reason: reason === "read_only" || reason === "permission" || reason === "in_trash" ? reason : "closed",
				});
			},
		});

		setYjsProvider(yjsProvider);
		setProviderNodeId(nodeId);

		function handleStatus() {
			const status = yjsProvider.getStatus();
			setSyncStatus(status);
			if (lastStatusRef.current !== status) {
				setSyncChanged(true);
				lastStatusRef.current = status;
			}
		}

		handleStatus();
		yjsProvider.on("status", handleStatus);

		function handleLoadFailed(failed: boolean) {
			setLoadFailed(failed);
		}

		setLoadFailed(yjsProvider.loadFailed);
		yjsProvider.on("loadFailed", handleLoadFailed);

		function handlePushRefused(reason: files_yjs_PushRefusalReason | null, persistent = false) {
			// Keep access warnings while this hook replaces the provider.
			if (persistent && reason) {
				persistentPushRefusalReasonRef.current = reason;
			}
			setPushRefusedReason(persistentPushRefusalReasonRef.current ?? reason);
		}

		// The event may fire before this listener is ready. Read the current reason too.
		setPushRefusedReason(persistentPushRefusalReasonRef.current ?? yjsProvider.pushRefusedReason);
		yjsProvider.on("pushRefused", handlePushRefused);

		const unregisterQaProvider = app_qa_register_files_yjs_provider(yjsProvider);

		return () => {
			const latestAccess = getLatestAccess();
			if (latestAccess.nodeId === nodeId && latestAccess.editable !== editable) {
				// Clear queued edits before `destroy()` can send them after the file locks or
				// the user loses write permission.
				yjsProvider.dropPendingUpdatesForAccessChange(latestAccess);
			}

			yjsProvider.off("status", handleStatus);
			yjsProvider.off("loadFailed", handleLoadFailed);
			yjsProvider.off("pushRefused", handlePushRefused);
			unregisterQaProvider();
			yjsProvider.destroy();
		};
	}, [editable, membershipId, nodeId, presenceStore, yjsLastSequenceId, userId, rootKind]);

	return yjsProvider && providerNodeId
		? {
				yjsProvider,
				providerNodeId,
				syncStatus,
				syncChanged,
				loadFailed,
				pushRefusedReason,
			}
		: undefined;
}

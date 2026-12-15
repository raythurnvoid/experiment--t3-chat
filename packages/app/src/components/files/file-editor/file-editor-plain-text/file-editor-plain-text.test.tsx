import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { files_unsaved_text_set_user, files_unsaved_text_get_snapshot } from "@/lib/files-unsaved-text.ts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { toast } from "sonner";
import { createRef, type Ref } from "react";

test.each(["read_only", "permission"] as const)("keeps and resets a draft when access becomes %s", async (reason) => {
	resolveQueryWithNonCollaborativeContent("{}\n");
	const view = renderPlainTextEditor({ nonCollaborative: true });
	await act(async () => {});
	act(() => {
		monacoHarness.createdModels[0]?.model.setValue("unsaved words");
	});
	view.rerender(
		<FileEditorPlainText
			target={{ kind: "saved", id: NODE_ID }}
			privateRequiredParents={[]}
			editable={false}
			editBlockReason={reason}
			nonCollaborative={true}
			monacoLanguageId="json"
			presenceStore={presenceStore}
			commentsPortalHost={null}
			toolbarPortalHost={view.toolbarPortalHost}
		/>,
	);
	expect(files_unsaved_text_get_snapshot()).toEqual([expect.objectContaining({ text: "unsaved words", reason })]);
	// A later Save after a new grant must not send the kept text again.
	expect(monacoHarness.createdModels[0]?.model.getValue(), "the editor goes back to the saved text").toBe("{}\n");
});

import type { app_convex_Id } from "@/lib/app-convex-client.ts";
import type { FileEditor_Ref } from "../file-editor.tsx";

const {
	tenantContextMock,
	pushMutationMock,
	fetchFileYjsStateAndTextMock,
	fetchPrivateFilePendingTextMock,
	savePrivateFilePendingTextMock,
	watchReviewRunMock,
	convexQueryMock,
	convexActionMock,
	monacoHarness,
} = vi.hoisted(() => ({
	tenantContextMock: vi.fn(),
	pushMutationMock: vi.fn(),
	fetchFileYjsStateAndTextMock: vi.fn(),
	fetchPrivateFilePendingTextMock: vi.fn(),
	savePrivateFilePendingTextMock: vi.fn(),
	watchReviewRunMock: vi.fn(),
	convexQueryMock: vi.fn(),
	convexActionMock: vi.fn(),
	// Shared state between the Editor mock and the tests: the created models with their language,
	// and the model-change listeners the component registered on mount.
	monacoHarness: {
		createdModels: [] as Array<{
			model: { getValue: () => string; setValue: (next: string) => void };
			languageId: string;
		}>,
		changeListeners: [] as Array<() => void>,
	},
}));

// Network boundary: the real hook talks to a live Convex client; tests feed the push result.
vi.mock("convex/react", () => ({
	useMutation: () => pushMutationMock,
}));

// Spy target: tests assert on the toasts the editor shows.
vi.mock("sonner", () => ({
	toast: { error: vi.fn(), warning: vi.fn() },
}));

// Provider boundary: the real useContext throws without an AppTenantProvider mounted above.
vi.mock("@/lib/app-tenant-context.tsx", () => ({
	AppTenantProvider: {
		useContext: () => tenantContextMock(),
	},
}));

// Provider boundary: private Save opens the queued review before clearing busy.
vi.mock("@/lib/app-activities-context.tsx", () => ({
	AppActivitiesProvider: {
		useContext: () => ({ watchReviewRun: watchReviewRunMock }),
	},
}));

// The real module creates a live ConvexReactClient at import (needs VITE_CONVEX_URL).
// A non-collaborative file never touches the Yjs mutation: it reads through the query and saves
// through the action, so both are mocked here.
vi.mock("@/lib/app-convex-client.ts", () => ({
	app_convex: {
		query: (...args: unknown[]) => convexQueryMock(...args),
		action: (...args: unknown[]) => convexActionMock(...args),
	},
	app_convex_api: {
		files_nodes: {
			yjs_push_update: "yjs_push_update",
		},
		files_nodes_content: {
			get_non_collaborative_file_content: "get_non_collaborative_file_content",
			replace_file_content: "replace_file_content",
		},
	},
}));

// Keep the real module. Fake only the network read; the Save path below runs the REAL
// text -> Y.Doc -> diff-update pipeline on real documents.
vi.mock("@/lib/files.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("@/lib/files.ts")>();
	return {
		...original,
		files_fetch_file_yjs_state_and_text: (...args: unknown[]) => fetchFileYjsStateAndTextMock(...args),
		files_fetch_private_file_pending_text: (...args: unknown[]) => fetchPrivateFilePendingTextMock(...args),
		files_save_private_file_pending_text: (...args: unknown[]) => savePrivateFilePendingTextMock(...args),
	};
});

// The model factory wrapper records each created model so tests can drive edits and assert the
// Monaco language it was given.
vi.mock("@/lib/files-monaco.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("@/lib/files-monaco.ts")>();
	return {
		...original,
		files_monaco_create_editor_model: (text: string, languageId: string) => {
			const model = original.files_monaco_create_editor_model(text, languageId);
			monacoHarness.createdModels.push({ model: model as never, languageId });
			return model;
		},
	};
});

// The real component loads the Monaco runtime; the stub only reports the language it received
// and hands the component a minimal editor on mount, like @monaco-editor/react would.
vi.mock("@monaco-editor/react", async () => {
	const { useEffect } = await import("react");
	return {
		// The app Monaco config calls loader.config at import time.
		loader: { config: () => {} },
		Editor: function Editor(props: { language?: string; onMount?: (editor: never, monaco: never) => void }) {
			const { language, onMount } = props;
			useEffect(() => {
				// Write edits into the current model like Monaco does, so tests see the text the
				// component pushes into the editor.
				let currentModel: { applyEdits: (edits: unknown) => void } | null = null;
				const fakeEditor = {
					updateOptions: () => {},
					layout: () => {},
					getModel: () => null,
					setModel: (model: typeof currentModel) => {
						currentModel = model;
					},
					onDidChangeModelContent: (listener: () => void) => {
						monacoHarness.changeListeners.push(listener);
						return { dispose() {} };
					},
					onDidChangeCursorSelection: () => ({ dispose() {} }),
					pushUndoStop: () => {},
					executeEdits: (_source: string, edits: unknown) => {
						currentModel?.applyEdits(edits);
						return true;
					},
				};
				onMount?.(fakeEditor as never, {} as never);
			}, []);
			return <div data-testid="monaco-editor" data-language={language} />;
		},
	};
});

// The view zone drives real Monaco view-zone APIs the fake editor does not have.
vi.mock("../file-editor-monaco-top-view-zone.tsx", () => ({
	FileEditorMonacoTopViewZone: function FileEditorMonacoTopViewZone() {
		return null;
	},
}));

// The snapshots modal and comments sidebar pull their own query stacks; not under test here.
vi.mock("../file-editor-snapshots-modal.tsx", () => ({
	FileEditorSnapshotsModal: function FileEditorSnapshotsModal() {
		return null;
	},
}));
vi.mock("../file-editor-comments-sidebar.tsx", () => ({
	FileEditorCommentsSidebar: function FileEditorCommentsSidebar() {
		return null;
	},
}));

import { FileEditorPlainText } from "./file-editor-plain-text.tsx";
import {
	files_monaco_language_id_of_content_type,
	files_resolve_effective_editor_view,
	files_yjs_root_kind_of_content_type,
	type files_PresenceStore,
	type files_PendingTarget,
} from "@/lib/files.ts";
import { files_yjs_doc_create_from_text } from "../../../../../shared/files-tiptap.ts";

const MEMBERSHIP_ID = "membership_1" as app_convex_Id<"organizations_workspaces_users">;
const NODE_ID = "node_json" as app_convex_Id<"files_nodes">;
const PRIVATE_TARGET: files_PendingTarget = {
	kind: "private",
	id: "pending_node_json" as app_convex_Id<"files_pending_nodes">,
};
const LAST_SEQUENCE_ID = "last_sequence_a" as app_convex_Id<"files_yjs_docs_last_sequences">;

const presenceStore = { localSessionId: "session_1" } as unknown as files_PresenceStore;

/**
 * Resolve the fetch mock with a real plain-text Y.Doc built from `text`, like the production
 * fetch would return for a converted `.json` upload.
 */
function resolveFetchWithPlainTextDoc(text: string, yjsLastSequenceId = LAST_SEQUENCE_ID) {
	const yjsDoc = files_yjs_doc_create_from_text({ text, rootKind: "plain_text" });
	if ("_nay" in yjsDoc) {
		throw new Error(yjsDoc._nay.message);
	}
	fetchFileYjsStateAndTextMock.mockResolvedValue({
		text: { _yay: text },
		yjsDoc,
		yjsSequence: 3,
		textKind: "plain_text",
		yjsLastSequenceId,
	});
}

/**
 * Answer the committed-content query the way the server does for a file with collaboration off.
 */
function resolveQueryWithNonCollaborativeContent(text: string) {
	convexQueryMock.mockResolvedValue({
		_yay: { text, textKind: "plain_text" },
	});
}

function renderPlainTextEditor(args?: {
	ref?: Ref<Pick<FileEditor_Ref, "getPreviewSnapshot">>;
	monacoLanguageId?: string;
	editable?: boolean;
	nonCollaborative?: boolean;
	withYjsLastSequenceId?: boolean;
	onPreviewSnapshotChange?: () => void;
	target?: files_PendingTarget;
	onTargetChange?: (target: files_PendingTarget) => void;
}) {
	const toolbarPortalHost = document.createElement("div");
	document.body.append(toolbarPortalHost);
	const rendered = render(
		<FileEditorPlainText
			ref={args?.ref}
			target={args?.target ?? { kind: "saved", id: NODE_ID }}
			privateRequiredParents={[]}
			editable={args?.editable ?? true}
			nonCollaborative={args?.nonCollaborative ?? false}
			yjsLastSequenceId={args?.nonCollaborative || args?.withYjsLastSequenceId === false ? undefined : LAST_SEQUENCE_ID}
			monacoLanguageId={args?.monacoLanguageId ?? "json"}
			presenceStore={presenceStore}
			commentsPortalHost={null}
			toolbarPortalHost={toolbarPortalHost}
			onPreviewSnapshotChange={args?.onPreviewSnapshotChange}
			onTargetChange={args?.onTargetChange}
		/>,
	);
	return { ...rendered, toolbarPortalHost };
}

let hoistingContainer: HTMLDivElement;

beforeEach(() => {
	files_unsaved_text_set_user("user_1");
	tenantContextMock.mockReturnValue({
		membershipId: MEMBERSHIP_ID,
		userId: "user_1",
		organizationId: "organization_1",
		organizationName: "team",
		workspaceId: "workspace_1",
		workspaceName: "home",
	});
	pushMutationMock.mockReset();
	pushMutationMock.mockResolvedValue({ _yay: { newSequence: 4 } });
	fetchFileYjsStateAndTextMock.mockReset();
	fetchPrivateFilePendingTextMock.mockReset();
	savePrivateFilePendingTextMock.mockReset();
	convexQueryMock.mockReset();
	convexActionMock.mockReset();
	monacoHarness.createdModels.length = 0;
	monacoHarness.changeListeners.length = 0;
	vi.mocked(toast.error).mockClear();
	vi.mocked(toast.warning).mockClear();

	// The component renders Monaco only when the app's overflow-widget host exists.
	hoistingContainer = document.createElement("div");
	hoistingContainer.id = "app_monaco_hoisting_container";
	document.body.append(hoistingContainer);
});

afterEach(() => {
	cleanup();
	files_unsaved_text_set_user(null);
	hoistingContainer.remove();
});

describe("view gating", () => {
	test("a JSON node renders the plain-text editor", async () => {
		// The node's stored content type decides the document shape, never the file name.
		const rootKind = files_yjs_root_kind_of_content_type("application/json");
		expect(rootKind).toBe("plain_text");

		// The route clamp redirects the rich default to the plain editor for that shape.
		const effectiveView = files_resolve_effective_editor_view({
			requestedView: "rich_text_editor",
			rootKind: rootKind ?? "rich_text",
		});
		expect(effectiveView).toBe("plain_text_editor");

		// And the mounted editor speaks the Monaco language of that content type.
		const monacoLanguageId = files_monaco_language_id_of_content_type("application/json");
		expect(monacoLanguageId).toBe("json");

		resolveFetchWithPlainTextDoc('{"answer": 42}\n');
		renderPlainTextEditor({ monacoLanguageId });

		expect(await screen.findByRole("group", { name: "Text editor actions" })).toBeTruthy();
		expect(screen.getByTestId("monaco-editor").getAttribute("data-language")).toBe("json");
		expect(monacoHarness.createdModels).toHaveLength(1);
		expect(monacoHarness.createdModels[0]?.languageId).toBe("json");
		expect(monacoHarness.createdModels[0]?.model.getValue()).toBe('{"answer": 42}\n');
		expect(fetchFileYjsStateAndTextMock).toHaveBeenCalledWith({
			membershipId: MEMBERSHIP_ID,
			nodeId: NODE_ID,
		});
	});
});

describe("FileEditorPlainText", () => {
	test.each(["", "private text\n"])("queues a private file with its current text: %j", async (text) => {
		const pendingUpdate = { _id: "pending_update_1", revision: 7 };
		fetchPrivateFilePendingTextMock.mockResolvedValue({
			_yay: { text, rootKind: "plain_text", pendingUpdate },
		});
		savePrivateFilePendingTextMock.mockResolvedValue({
			_yay: { kind: "queued", runId: "run", activityId: "activity" },
		});
		const onTargetChange = vi.fn();
		const ref = createRef<Pick<FileEditor_Ref, "getPreviewSnapshot">>();
		renderPlainTextEditor({ target: PRIVATE_TARGET, onTargetChange, ref });
		await act(async () => {});

		expect(fetchPrivateFilePendingTextMock).toHaveBeenCalledWith({
			membershipId: MEMBERSHIP_ID,
			target: PRIVATE_TARGET,
		});
		expect(fetchFileYjsStateAndTextMock).not.toHaveBeenCalled();
		expect(convexQueryMock).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Sync" })).toBeNull();
		expect(ref.current?.getPreviewSnapshot()).toMatchObject({
			target: PRIVATE_TARGET,
			sourceKind: "proposed_changes",
			pendingUpdate,
		});
		const currentText = text ? "edited private text\n" : "";
		act(() => {
			monacoHarness.createdModels[0]!.model.setValue(currentText);
			monacoHarness.changeListeners.forEach((listener) => listener());
		});
		const saveButton = screen.getByRole("button", { name: "Save" });
		expect(saveButton.hasAttribute("disabled")).toBe(false);
		fireEvent.click(saveButton);
		await act(async () => {});

		expect(savePrivateFilePendingTextMock).toHaveBeenCalledWith({
			membershipId: MEMBERSHIP_ID,
			target: PRIVATE_TARGET,
			pendingUpdateId: pendingUpdate._id,
			reviewedRevision: pendingUpdate.revision,
			requiredParents: [],
			text: currentText,
			onUpserted: expect.any(Function),
			watchReviewRun: watchReviewRunMock,
		});
		expect(onTargetChange, "queued work keeps the private file selected").not.toHaveBeenCalled();
		expect(monacoHarness.createdModels[0]!.model.getValue(), "queued work keeps the current text").toBe(currentText);
		expect(convexActionMock).not.toHaveBeenCalled();
		expect(pushMutationMock).not.toHaveBeenCalled();
	});

	test("stays on the draft while a review run saves it with its new folders", async () => {
		fetchPrivateFilePendingTextMock.mockResolvedValue({
			_yay: { text: "draft\n", rootKind: "plain_text", pendingUpdate: { _id: "pending_update_1", revision: 7 } },
		});
		savePrivateFilePendingTextMock.mockResolvedValue({
			_yay: { kind: "queued", runId: "run", activityId: "activity" },
		});
		const onTargetChange = vi.fn();
		renderPlainTextEditor({ target: PRIVATE_TARGET, onTargetChange });
		await act(async () => {});

		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await act(async () => {});

		expect(savePrivateFilePendingTextMock).toHaveBeenCalledOnce();
		expect(toast.error).not.toHaveBeenCalled();
		expect(onTargetChange).not.toHaveBeenCalled();
	});

	test("keeps a private edit after a stale Save is refused", async () => {
		fetchPrivateFilePendingTextMock.mockResolvedValue({
			_yay: { text: "draft\n", rootKind: "plain_text", pendingUpdate: { _id: "pending_update_1", revision: 7 } },
		});
		savePrivateFilePendingTextMock.mockResolvedValue({ _nay: { message: "This draft changed. Reload it." } });
		const onTargetChange = vi.fn();
		renderPlainTextEditor({ target: PRIVATE_TARGET, onTargetChange });
		await act(async () => {});
		act(() => {
			monacoHarness.createdModels[0]!.model.setValue("local edit\n");
			monacoHarness.changeListeners.forEach((listener) => listener());
		});
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await act(async () => {});

		expect(toast.error).toHaveBeenCalledWith("This draft changed. Reload it.");
		expect(monacoHarness.createdModels[0]!.model.getValue()).toBe("local edit\n");
		expect(onTargetChange).not.toHaveBeenCalled();
	});

	test.each([false, true])(
		"retries with its own private revision and keeps local text when another actor changed it: %s",
		async (anotherActorChanged) => {
			fetchPrivateFilePendingTextMock.mockResolvedValue({
				_yay: { text: "draft\n", rootKind: "plain_text", pendingUpdate: { _id: "pending_update_1", revision: 7 } },
			});
			savePrivateFilePendingTextMock
				.mockImplementationOnce(async (args: { onUpserted?: (revision: number) => void }) => {
					args.onUpserted?.(8);
					return { _nay: { message: "Save the copied media first." } };
				})
				.mockImplementationOnce(async (args: { reviewedRevision: number; onUpserted?: (revision: number) => void }) => {
					if (args.reviewedRevision !== (anotherActorChanged ? 9 : 8)) {
						return { _nay: { message: "This draft changed. Reload it." } };
					}
					args.onUpserted?.(9);
					return { _yay: { target: { kind: "saved", id: NODE_ID } } };
				});
			const onTargetChange = vi.fn();
			renderPlainTextEditor({ target: PRIVATE_TARGET, onTargetChange });
			await act(async () => {});
			const model = monacoHarness.createdModels[0]!.model;
			act(() => {
				model.setValue("local edit\n");
				monacoHarness.changeListeners.forEach((listener) => listener());
			});
			const saveButton = screen.getByRole("button", { name: "Save" });
			fireEvent.click(saveButton);
			await act(async () => {});

			expect(toast.error).toHaveBeenCalledWith("Save the copied media first.");
			expect(saveButton.hasAttribute("disabled")).toBe(false);
			expect(model.getValue()).toBe("local edit\n");
			expect(onTargetChange).not.toHaveBeenCalled();
			// A fresh read could see someone else's edit. Retry must keep our acknowledged revision.
			fetchPrivateFilePendingTextMock.mockResolvedValue({
				_yay: {
					text: "another edit\n",
					rootKind: "plain_text",
					pendingUpdate: { _id: "pending_update_1", revision: 9 },
				},
			});
			act(() => {
				model.setValue("local edit and unsent text\n");
				monacoHarness.changeListeners.forEach((listener) => listener());
			});
			fireEvent.click(saveButton);
			await act(async () => {});

			expect(savePrivateFilePendingTextMock.mock.calls.map(([args]) => args.reviewedRevision)).toEqual([7, 8]);
			expect(savePrivateFilePendingTextMock.mock.calls.map(([args]) => args.text)).toEqual([
				"local edit\n",
				"local edit and unsent text\n",
			]);
			expect(model.getValue()).toBe("local edit and unsent text\n");
			expect(fetchPrivateFilePendingTextMock).toHaveBeenCalledTimes(1);
			if (anotherActorChanged) {
				expect(toast.error).toHaveBeenLastCalledWith("This draft changed. Reload it.");
				expect(onTargetChange).not.toHaveBeenCalled();
			} else {
				expect(toast.error).toHaveBeenCalledTimes(1);
				expect(onTargetChange).toHaveBeenCalledExactlyOnceWith({ kind: "saved", id: NODE_ID });
			}
		},
	);

	test("keeps an unreadable private file closed", async () => {
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			fetchPrivateFilePendingTextMock.mockResolvedValue({ _nay: { message: "This draft is still preparing." } });
			renderPlainTextEditor({ target: PRIVATE_TARGET });
			expect(await screen.findByRole("alert")).toBeTruthy();
			expect(screen.queryByTestId("monaco-editor")).toBeNull();
			expect(fetchFileYjsStateAndTextMock).not.toHaveBeenCalled();
			expect(savePrivateFilePendingTextMock).not.toHaveBeenCalled();
		} finally {
			consoleErrorSpy.mockRestore();
		}
	});

	test.each([false, true])(
		"preview reads immediate local typing with collaboration off: %s",
		async (nonCollaborative) => {
			const ref = createRef<Pick<FileEditor_Ref, "getPreviewSnapshot">>();
			const onPreviewSnapshotChange = vi.fn();
			if (nonCollaborative) resolveQueryWithNonCollaborativeContent("saved\n");
			else resolveFetchWithPlainTextDoc("saved\n");
			const { unmount } = renderPlainTextEditor({ ref, nonCollaborative, onPreviewSnapshotChange });
			await act(async () => {});

			expect(ref.current?.getPreviewSnapshot()).toMatchObject({
				text: "saved\n",
				sourceKind: "editor_draft",
				isDirty: false,
				membershipId: MEMBERSHIP_ID,
				target: { kind: "saved", id: NODE_ID },
				rootKind: "plain_text",
				yjsLastSequenceId: nonCollaborative ? null : LAST_SEQUENCE_ID,
				pendingUpdate: null,
			});
			onPreviewSnapshotChange.mockClear();
			act(() => {
				monacoHarness.createdModels[0]!.model.setValue("local draft\n");
				monacoHarness.changeListeners.forEach((listener) => listener());
			});
			// Preview can open before the 250 ms Save debounce finishes.
			expect(ref.current?.getPreviewSnapshot()).toMatchObject({ text: "local draft\n", isDirty: true });
			expect(onPreviewSnapshotChange).toHaveBeenCalled();
			expect(pushMutationMock).not.toHaveBeenCalled();
			expect(convexActionMock).not.toHaveBeenCalled();
			unmount();
			expect(ref.current).toBeNull();
		},
	);

	test("waits for the collaborative lineage before fetching file content", async () => {
		const { container } = renderPlainTextEditor({ withYjsLastSequenceId: false });
		await act(async () => {});

		expect(container.querySelector(".FileEditorPlainTextSkeleton")).not.toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(fetchFileYjsStateAndTextMock).not.toHaveBeenCalled();
	});

	test("Save pushes the edit and surfaces a push refusal as a visible error", async () => {
		vi.useFakeTimers();
		try {
			resolveFetchWithPlainTextDoc("{}\n");
			pushMutationMock.mockResolvedValue({ _nay: { message: "Permission denied" } });

			renderPlainTextEditor();
			// Flush the content fetch so the editor mounts and registers its change listener.
			await act(async () => {});

			const saveButton = screen.getByRole("button", { name: "Save" });
			expect(saveButton.hasAttribute("disabled")).toBe(true);

			// Type into the model like Monaco would, then let the dirty-check debounce fire.
			const model = monacoHarness.createdModels[0]?.model;
			expect(model).toBeTruthy();
			act(() => {
				model?.setValue('{"answer": 42}\n');
				for (const listener of monacoHarness.changeListeners) listener();
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(250);
			});
			expect(saveButton.hasAttribute("disabled")).toBe(false);

			fireEvent.click(saveButton);
			await act(async () => {});

			expect(pushMutationMock).toHaveBeenCalledTimes(1);
			expect(pushMutationMock).toHaveBeenCalledWith({
				membershipId: MEMBERSHIP_ID,
				nodeId: NODE_ID,
				update: expect.any(ArrayBuffer),
				sessionId: "session_1",
				expectedYjsLastSequenceId: LAST_SEQUENCE_ID,
			});
			// The refused Save must not look like a no-op. The refused text moves to Unsaved text.
			expect(toast.error).toHaveBeenCalledWith("Permission denied");
		} finally {
			vi.useRealTimers();
		}
	});

	test("a successful Save returns the toolbar to clean", async () => {
		vi.useFakeTimers();
		try {
			resolveFetchWithPlainTextDoc("{}\n");

			renderPlainTextEditor();
			await act(async () => {});

			const saveButton = screen.getByRole("button", { name: "Save" });
			const model = monacoHarness.createdModels[0]?.model;
			act(() => {
				model?.setValue('{"answer": 42}\n');
				for (const listener of monacoHarness.changeListeners) listener();
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(250);
			});

			fireEvent.click(saveButton);
			await act(async () => {});

			expect(pushMutationMock).toHaveBeenCalledTimes(1);
			expect(toast.error).not.toHaveBeenCalled();
			// The pushed content is the new baseline, so Save disarms again.
			expect(saveButton.hasAttribute("disabled")).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	test("reloads the same node when its collaboration mode and lineage change", async () => {
		vi.useFakeTimers();
		try {
			resolveFetchWithPlainTextDoc('{"mode":"collaborative-a"}\n');
			const { rerender, toolbarPortalHost } = renderPlainTextEditor();
			await act(async () => {});
			expect(monacoHarness.createdModels.at(-1)?.model.getValue()).toBe('{"mode":"collaborative-a"}\n');

			resolveQueryWithNonCollaborativeContent('{"mode":"off"}\n');
			rerender(
				<FileEditorPlainText
					target={{ kind: "saved", id: NODE_ID }}
					privateRequiredParents={[]}
					editable={true}
					nonCollaborative={true}
					monacoLanguageId="json"
					presenceStore={presenceStore}
					commentsPortalHost={null}
					toolbarPortalHost={toolbarPortalHost}
				/>,
			);
			await act(async () => {});
			expect(monacoHarness.createdModels.at(-1)?.model.getValue()).toBe('{"mode":"off"}\n');

			const lastSequenceB = "last_sequence_b" as app_convex_Id<"files_yjs_docs_last_sequences">;
			resolveFetchWithPlainTextDoc('{"mode":"collaborative-b"}\n', lastSequenceB);
			rerender(
				<FileEditorPlainText
					target={{ kind: "saved", id: NODE_ID }}
					privateRequiredParents={[]}
					editable={true}
					nonCollaborative={false}
					yjsLastSequenceId={lastSequenceB}
					monacoLanguageId="json"
					presenceStore={presenceStore}
					commentsPortalHost={null}
					toolbarPortalHost={toolbarPortalHost}
				/>,
			);
			await act(async () => {});

			const currentModel = monacoHarness.createdModels.at(-1)?.model;
			expect(currentModel?.getValue()).toBe('{"mode":"collaborative-b"}\n');
			act(() => {
				currentModel?.setValue('{"mode":"saved-b"}\n');
				monacoHarness.changeListeners.at(-1)?.();
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(250);
			});
			fireEvent.click(screen.getByRole("button", { name: "Save" }));
			await act(async () => {});
			expect(pushMutationMock).toHaveBeenLastCalledWith(
				expect.objectContaining({ expectedYjsLastSequenceId: lastSequenceB }),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	test("reloads the same collaborative mode when only its lineage changes", async () => {
		vi.useFakeTimers();
		try {
			const ref = createRef<Pick<FileEditor_Ref, "getPreviewSnapshot">>();
			resolveFetchWithPlainTextDoc('{"lineage":"a"}\n');
			const { rerender, toolbarPortalHost } = renderPlainTextEditor({ ref });
			await act(async () => {});

			const lastSequenceB = "last_sequence_b" as app_convex_Id<"files_yjs_docs_last_sequences">;
			resolveFetchWithPlainTextDoc('{"lineage":"b"}\n', lastSequenceB);
			rerender(
				<FileEditorPlainText
					ref={ref}
					target={{ kind: "saved", id: NODE_ID }}
					privateRequiredParents={[]}
					editable={true}
					nonCollaborative={false}
					yjsLastSequenceId={lastSequenceB}
					monacoLanguageId="json"
					presenceStore={presenceStore}
					commentsPortalHost={null}
					toolbarPortalHost={toolbarPortalHost}
				/>,
			);
			expect(ref.current).toBeNull();
			await act(async () => {});

			const currentModel = monacoHarness.createdModels.at(-1)?.model;
			expect(currentModel?.getValue()).toBe('{"lineage":"b"}\n');
			expect(ref.current?.getPreviewSnapshot()).toMatchObject({
				text: '{"lineage":"b"}\n',
				yjsLastSequenceId: lastSequenceB,
			});
			act(() => {
				currentModel?.setValue('{"lineage":"saved-b"}\n');
				monacoHarness.changeListeners.at(-1)?.();
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(250);
			});
			fireEvent.click(screen.getByRole("button", { name: "Save" }));
			await act(async () => {});
			expect(pushMutationMock).toHaveBeenLastCalledWith(
				expect.objectContaining({ expectedYjsLastSequenceId: lastSequenceB }),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	test("each non-collaborative Save replaces the whole text", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("{}\n");
			convexActionMock.mockResolvedValue({ _yay: null });

			renderPlainTextEditor({ nonCollaborative: true });
			await act(async () => {});

			// The committed text comes from the query, not from the Yjs fetch. A file with no
			// document must never reach that fetch.
			expect(convexQueryMock).toHaveBeenCalledWith("get_non_collaborative_file_content", {
				membershipId: MEMBERSHIP_ID,
				nodeId: NODE_ID,
			});
			expect(fetchFileYjsStateAndTextMock).not.toHaveBeenCalled();
			expect(screen.queryByRole("button", { name: "Sync" })).toBeNull();

			const saveButton = screen.getByRole("button", { name: "Save" });
			const model = monacoHarness.createdModels[0]?.model;
			act(() => {
				model?.setValue('{"answer": 42}\n');
				for (const listener of monacoHarness.changeListeners) listener();
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(250);
			});

			fireEvent.click(saveButton);
			await act(async () => {});

			// The whole buffer goes. No Yjs update is pushed.
			expect(convexActionMock).toHaveBeenCalledWith("replace_file_content", {
				membershipId: MEMBERSHIP_ID,
				nodeId: NODE_ID,
				text: '{"answer": 42}\n',
				requestId: expect.any(String),
			});
			expect(pushMutationMock).not.toHaveBeenCalled();
			expect(convexActionMock.mock.calls.at(-1)?.[1]).not.toHaveProperty("baseAssetId");
			expect(toast.error).not.toHaveBeenCalled();
			expect(saveButton.hasAttribute("disabled")).toBe(true);

			act(() => {
				model?.setValue('{"answer": 43}\n');
				for (const listener of monacoHarness.changeListeners) listener();
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(250);
			});
			fireEvent.click(saveButton);
			await act(async () => {});
			expect(convexActionMock).toHaveBeenLastCalledWith("replace_file_content", {
				membershipId: MEMBERSHIP_ID,
				nodeId: NODE_ID,
				text: '{"answer": 43}\n',
				requestId: expect.any(String),
			});
		} finally {
			vi.useRealTimers();
		}
	});

	test.each([false, true])("Save retry keeps its request only for the same text: changed %s", async (changed) => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("{}\n");
			convexActionMock.mockRejectedValueOnce(new Error("Save reply lost")).mockResolvedValue({ _yay: null });
			renderPlainTextEditor({ nonCollaborative: true });
			await act(async () => {});
			const saveButton = screen.getByRole("button", { name: "Save" });
			const model = monacoHarness.createdModels[0]?.model;
			act(() => {
				model?.setValue('{"answer": 42}\n');
				for (const listener of monacoHarness.changeListeners) listener();
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(250);
			});
			fireEvent.click(saveButton);
			await act(async () => {});
			const firstRequest = convexActionMock.mock.calls[0]?.[1];
			expect(firstRequest?.requestId, "a Save carries a retry identity").toEqual(expect.any(String));
			expect(saveButton.hasAttribute("disabled")).toBe(false);
			expect(toast.error).toHaveBeenCalledWith("Save reply lost");
			if (changed) {
				act(() => {
					model?.setValue('{"answer": 43}\n');
					for (const listener of monacoHarness.changeListeners) listener();
				});
				await act(async () => {
					await vi.advanceTimersByTimeAsync(250);
				});
			}
			fireEvent.click(saveButton);
			await act(async () => {});
			const retry = convexActionMock.mock.calls[1]?.[1];
			expect(retry?.text).toBe(changed ? '{"answer": 43}\n' : firstRequest.text);
			expect(retry?.requestId === firstRequest.requestId, "only the same submitted text reuses its request").toBe(
				!changed,
			);
			expect(saveButton.hasAttribute("disabled")).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	test("typing while Save is in flight keeps Save enabled", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("{}\n");

			// Hold the save open so the test can type inside the in-flight window, the way a slow
			// network lets a member keep typing after pressing Save.
			let finishSave: (value: unknown) => void = () => {};
			convexActionMock.mockReturnValue(
				new Promise((resolve) => {
					finishSave = resolve;
				}),
			);

			renderPlainTextEditor({ nonCollaborative: true });
			await act(async () => {});

			const saveButton = screen.getByRole("button", { name: "Save" });
			const model = monacoHarness.createdModels[0]?.model;
			act(() => {
				model?.setValue('{"answer": 42}\n');
				for (const listener of monacoHarness.changeListeners) listener();
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(250);
			});

			fireEvent.click(saveButton);
			await act(async () => {});

			// Keystrokes that land after the save took its snapshot of the text.
			act(() => {
				model?.setValue('{"answer": 43}\n');
				for (const listener of monacoHarness.changeListeners) listener();
			});

			await act(async () => {
				finishSave({ _yay: null });
			});

			// The save persisted `42`, so `43` is still only local and Save must stay usable.
			expect(convexActionMock).toHaveBeenCalledWith("replace_file_content", {
				membershipId: MEMBERSHIP_ID,
				nodeId: NODE_ID,
				text: '{"answer": 42}\n',
				requestId: expect.any(String),
			});
			expect(model?.getValue()).toBe('{"answer": 43}\n');
			expect(saveButton.hasAttribute("disabled")).toBe(false);

			// The second Save captures the later typing.
			fireEvent.click(saveButton);
			await act(async () => {});
			expect(convexActionMock).toHaveBeenLastCalledWith("replace_file_content", {
				membershipId: MEMBERSHIP_ID,
				nodeId: NODE_ID,
				text: '{"answer": 43}\n',
				requestId: expect.any(String),
			});
		} finally {
			vi.useRealTimers();
		}
	});

	test("a refused non-collaborative Save shows the refusal and keeps the buffer dirty", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("{}\n");
			convexActionMock.mockResolvedValue({
				_nay: {
					message: "This file is read-only.",
				},
			});

			renderPlainTextEditor({ nonCollaborative: true });
			await act(async () => {});

			const saveButton = screen.getByRole("button", { name: "Save" });
			const model = monacoHarness.createdModels[0]?.model;
			act(() => {
				model?.setValue('{"answer": 42}\n');
				for (const listener of monacoHarness.changeListeners) listener();
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(250);
			});

			fireEvent.click(saveButton);
			await act(async () => {});

			// The refusal must be visible, and Save must stay armed: the text is still only local.
			expect(toast.error).toHaveBeenCalledWith("This file is read-only.");
			expect(saveButton.hasAttribute("disabled")).toBe(false);
			expect(model?.getValue()).toBe('{"answer": 42}\n');
		} finally {
			vi.useRealTimers();
		}
	});

	test("after a Save refused in Trash, the next Save sends only new edits on the saved text", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("{}\n");
			convexActionMock
				.mockResolvedValueOnce({ _nay: { name: "in_trash", message: '"a.json" is in Trash. Restore it first.' } })
				.mockResolvedValue({ _yay: null });

			renderPlainTextEditor({ nonCollaborative: true });
			await act(async () => {});

			const saveButton = screen.getByRole("button", { name: "Save" });
			const model = monacoHarness.createdModels[0]!.model;
			const typeAndWait = async (text: string) => {
				act(() => {
					model.setValue(model.getValue() + text);
					for (const listener of monacoHarness.changeListeners) listener();
				});
				await act(async () => {
					await vi.advanceTimersByTimeAsync(250);
				});
			};

			await typeAndWait("refused");
			fireEvent.click(saveButton);
			await act(async () => {});
			expect(files_unsaved_text_get_snapshot()).toEqual([
				expect.objectContaining({ text: "{}\nrefused", reason: "in_trash" }),
			]);

			// The file was restored in another tab. The member types again and saves.
			await typeAndWait("new");
			fireEvent.click(saveButton);
			await act(async () => {});
			expect(convexActionMock.mock.calls.at(-1)?.[1]?.text, "the refused text is not sent again").toBe("{}\nnew");
		} finally {
			vi.useRealTimers();
		}
	});

	test("keeps the full draft when the editor closes on unsaved changes", async () => {
		resolveQueryWithNonCollaborativeContent("{}\n");
		const { unmount } = renderPlainTextEditor({ nonCollaborative: true });
		await act(async () => {});

		const model = monacoHarness.createdModels[0]?.model;
		act(() => {
			model?.setValue('{"answer": 42}\n');
			for (const listener of monacoHarness.changeListeners) listener();
		});
		unmount();

		expect(files_unsaved_text_get_snapshot().map((capture) => capture.text)).toEqual(['{"answer": 42}\n']);
	});

	test("keeps an unsent collaborative draft when the editor closes", async () => {
		// A pending write can still fail after this view closes.
		resolveFetchWithPlainTextDoc("{}\n");
		const { unmount } = renderPlainTextEditor();
		await act(async () => {});

		const model = monacoHarness.createdModels[0]?.model;
		act(() => {
			model?.setValue('{"answer": 42}\n');
			for (const listener of monacoHarness.changeListeners) listener();
		});
		unmount();

		expect(files_unsaved_text_get_snapshot().map((capture) => capture.text)).toEqual(['{"answer": 42}\n']);
	});

	test("no warning when the editor closes right after a successful Save", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("{}\n");
			convexActionMock.mockResolvedValue({ _yay: null });

			const { unmount } = renderPlainTextEditor({ nonCollaborative: true });
			await act(async () => {});

			const model = monacoHarness.createdModels[0]?.model;
			act(() => {
				model?.setValue('{"answer": 42}\n');
				for (const listener of monacoHarness.changeListeners) listener();
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(250);
			});
			fireEvent.click(screen.getByRole("button", { name: "Save" }));
			await act(async () => {});
			unmount();

			expect(toast.warning).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	test("a refused content read keeps the editor closed with a visible alert", async () => {
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			fetchFileYjsStateAndTextMock.mockResolvedValue({
				text: { _nay: { name: "nay", message: "Failed to reconstruct content" } },
			});

			renderPlainTextEditor();

			const alert = await screen.findByRole("alert");
			expect(alert.textContent).toContain("the editor stays closed");
			// No editor mounts over a stand-in document: a fabricated empty baseline would make
			// every later Save diff the user's typing against emptiness.
			expect(screen.queryByTestId("monaco-editor")).toBeNull();
			expect(monacoHarness.createdModels).toHaveLength(0);
		} finally {
			consoleErrorSpy.mockRestore();
		}
	});
});

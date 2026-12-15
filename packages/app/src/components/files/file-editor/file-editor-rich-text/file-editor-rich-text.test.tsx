import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { files_unsaved_text_set_user, files_unsaved_text_get_snapshot } from "@/lib/files-unsaved-text.ts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { toast } from "sonner";

test.each(["read_only", "permission"] as const)("keeps and resets a draft when access becomes %s", async (reason) => {
	vi.useFakeTimers();
	try {
		resolveQueryWithNonCollaborativeContent("alpha\n");
		const view = renderNonCollabRichEditor();
		await flushEditorMount();
		await typeIntoEditor(" beta");
		view.rerender(
			<FileEditorRichTextNonCollab
				target={{ kind: "saved", id: NODE_ID }}
				privateRequiredParents={[]}
				editable={false}
				editBlockReason={reason}
				presenceStore={presenceStore}
				commentsPortalHost={null}
				toolbarPortalHost={view.toolbarPortalHost}
			/>,
		);
		expect(files_unsaved_text_get_snapshot()).toEqual([expect.objectContaining({ text: "alpha beta\n", reason })]);
		// A later Save after a new grant must not send the kept text again.
		expect(editorHarness.editor?.getText(), "the editor goes back to the saved text").toBe("alpha");
	} finally {
		vi.useRealTimers();
	}
});

import type { app_convex_Id } from "@/lib/app-convex-client.ts";
import type { AppElementId } from "@/lib/dom-utils.ts";

const {
	tenantContextMock,
	convexQueryMock,
	convexActionMock,
	fetchPrivateFilePendingTextMock,
	savePrivateFilePendingTextMock,
	watchReviewRunMock,
	threadQueriesMock,
	editorHarness,
} = vi.hoisted(() => ({
	tenantContextMock: vi.fn(),
	convexQueryMock: vi.fn(),
	convexActionMock: vi.fn(),
	fetchPrivateFilePendingTextMock: vi.fn(),
	savePrivateFilePendingTextMock: vi.fn(),
	watchReviewRunMock: vi.fn(),
	threadQueriesMock: vi.fn(),
	// The drag handle is the one mounted child that already receives the Tiptap instance, so the
	// stub below hands it to the tests. That is how a test types into the real document.
	// The comment tool stub adds `commentCommit` here, so a test can run the comment save without
	// driving the popover and its own mutation stack.
	editorHarness: {
		editor: null as null | import("@tiptap/core").Editor,
		commentCommit: null as null | {
			disabledReason: string | null;
			commit: () => Promise<boolean>;
		},
	},
}));

// Spy target: tests assert on the toasts the editor shows.
vi.mock("sonner", () => ({
	toast: { error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

// Provider boundary: the real useContext throws without an AppTenantProvider mounted above.
vi.mock("@/lib/app-tenant-context.tsx", () => ({
	AppTenantProvider: {
		useContext: () => tenantContextMock(),
	},
}));

// Provider boundary: private Save hands this review starter to the save helper.
vi.mock("@/lib/app-activities-context.tsx", () => ({
	AppActivitiesProvider: {
		useContext: () => ({ watchReviewRun: watchReviewRunMock }),
	},
}));

// The real module creates a live ConvexReactClient at import (needs VITE_CONVEX_URL).
vi.mock("@/lib/app-convex-client.ts", () => ({
	app_convex: {
		query: (...args: unknown[]) => convexQueryMock(...args),
		action: (...args: unknown[]) => convexActionMock(...args),
	},
	app_convex_api: {
		files_tree: { get_file_node_for_membership: "get_file_node_for_membership" },
		files_nodes_content: {
			get_non_collaborative_file_content: "get_non_collaborative_file_content",
			replace_file_content: "replace_file_content",
		},
		channels: { get_file_channel: "get_file_channel" },
		channels_messages: { get_thread_by_root: "get_thread_by_root" },
	},
}));

vi.mock("@/lib/files.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("@/lib/files.ts")>();
	return {
		...original,
		files_fetch_private_file_pending_text: (...args: unknown[]) => fetchPrivateFilePendingTextMock(...args),
		files_save_private_file_pending_text: (...args: unknown[]) => savePrivateFilePendingTextMock(...args),
	};
});

// The per-mark queries show which document the comments layer is reading.
vi.mock("convex/react", async (importOriginal) => ({
	...(await importOriginal<typeof import("convex/react")>()),
	useQuery: () => null,
	useQueries: (queries: Record<string, unknown>) => {
		threadQueriesMock(queries);
		return {};
	},
}));

// The snapshots modal owns its own query stack. The stub only exposes the restore callback, so a
// test can trigger a restore the way a confirmed snapshot does.
vi.mock("../file-editor-snapshots-modal.tsx", () => ({
	FileEditorSnapshotsModal: function FileEditorSnapshotsModal(props: { onApplySnapshotText: () => void }) {
		return (
			<button type="button" onClick={props.onApplySnapshotText}>
				Apply snapshot
			</button>
		);
	},
}));

vi.mock("../file-editor-comments-sidebar.tsx", () => ({
	FileEditorCommentsSidebar: function FileEditorCommentsSidebar() {
		return null;
	},
}));

// The real comment tool opens a popover and creates the thread through its own Convex mutation.
// None of that is under test here; the stub only exposes the `commentCommit` the editor built.
vi.mock("./file-editor-rich-text-tools-comment.tsx", () => ({
	FileEditorRichTextToolsComment: function FileEditorRichTextToolsComment(props: {
		commentCommit: null | { disabledReason: string | null; commit: () => Promise<boolean> };
	}) {
		editorHarness.commentCommit = props.commentCommit;
		return null;
	},
}));

// The real drag handle measures DOM boxes the test environment does not lay out. The stub keeps
// the editor instance it is given so tests can edit the document the way a member would.
vi.mock("./file-editor-rich-text-drag-handle.tsx", () => ({
	FileEditorRichTextDragHandle: function FileEditorRichTextDragHandle(props: { editor: never }) {
		editorHarness.editor = props.editor;
		return null;
	},
}));

import { FileEditorRichTextNonCollab } from "./file-editor-rich-text.tsx";
import type { files_PendingTarget, files_PresenceStore } from "@/lib/files.ts";

const MEMBERSHIP_ID = "membership_1" as app_convex_Id<"organizations_workspaces_users">;
const NODE_ID = "node_markdown" as app_convex_Id<"files_nodes">;
const PRIVATE_TARGET: files_PendingTarget = {
	kind: "private",
	id: "pending_node_markdown" as app_convex_Id<"files_pending_nodes">,
};

const presenceStore = { localSessionId: "session_1" } as unknown as files_PresenceStore;

/**
 * Answer the committed-content query the way the server does for a file with collaboration off.
 */
function resolveQueryWithNonCollaborativeContent(text: string) {
	convexQueryMock.mockResolvedValue({ _yay: { text, textKind: "rich_text" } });
}

function renderNonCollabRichEditor(args?: {
	editable?: boolean;
	target?: files_PendingTarget;
	onTargetChange?: (target: files_PendingTarget) => void;
}) {
	const toolbarPortalHost = document.createElement("div");
	document.body.append(toolbarPortalHost);
	// The bubble renders nothing without this container, and the comment tool lives inside it.
	const hoistingContainer = document.createElement("div");
	hoistingContainer.id = "app_tiptap_hoisting_container" satisfies AppElementId;
	document.body.append(hoistingContainer);
	const rendered = render(
		<FileEditorRichTextNonCollab
			target={args?.target ?? { kind: "saved", id: NODE_ID }}
			privateRequiredParents={[]}
			editable={args?.editable ?? true}
			presenceStore={presenceStore}
			commentsPortalHost={null}
			toolbarPortalHost={toolbarPortalHost}
			onTargetChange={args?.onTargetChange}
		/>,
	);
	return { ...rendered, toolbarPortalHost };
}

/**
 * One paragraph carrying a comment mark, written the way the serializer writes it.
 */
function comment_markdown(threadId: string, word: string) {
	return `<span data-type="comment" data-lb-thread-id="${threadId}">${word}</span>\n`;
}

/**
 * The root ids the anchored comments layer asked for on its last render.
 */
function last_requested_thread_ids() {
	return Object.keys(threadQueriesMock.mock.calls.at(-1)?.[0] ?? {});
}

/**
 * Flush the content query, the editor mount, and the effects the mount schedules.
 */
async function flushEditorMount() {
	await act(async () => {});
	// Novel creates the editor from a timer, so a test on fake timers has to let it run.
	if (vi.isFakeTimers()) {
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1);
		});
	}
	await act(async () => {});
}

/**
 * Type at the end of the document, then let the 400 ms dirty debounce land.
 */
async function typeIntoEditor(content: string) {
	const editor = editorHarness.editor;
	if (!editor) {
		throw new Error("Expected the mounted editor to be captured");
	}

	act(() => {
		// Append at the end of the last text block; the mounted selection sits at the start.
		editor.commands.insertContentAt(editor.state.doc.content.size - 1, content);
	});
	await act(async () => {
		await vi.advanceTimersByTimeAsync(400);
	});
}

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
	convexQueryMock.mockReset();
	convexActionMock.mockReset();
	fetchPrivateFilePendingTextMock.mockReset();
	savePrivateFilePendingTextMock.mockReset();
	threadQueriesMock.mockReset();
	editorHarness.editor = null;
	editorHarness.commentCommit = null;
	vi.mocked(toast.error).mockClear();
	vi.mocked(toast.info).mockClear();
	vi.mocked(toast.warning).mockClear();
});

afterEach(() => {
	cleanup();
	files_unsaved_text_set_user(null);
	document.getElementById("app_tiptap_hoisting_container" satisfies AppElementId)?.remove();
});

/**
 * Put a comment mark on the first word, the way the composer does after the thread is created.
 */
function addCommentMarkOnFirstWord(threadId: string) {
	const editor = editorHarness.editor;
	if (!editor) {
		throw new Error("Expected the mounted editor to be captured");
	}

	act(() => {
		editor.chain().setTextSelection({ from: 1, to: 6 }).addComment(threadId).run();
	});
}

/**
 * The commit and the editor share one event loop turn, so a test that wants to type while the
 * save is waiting has to hold the action open by hand.
 */
function createDeferredAction<T>() {
	let resolveAction: (value: T) => void = () => {};
	const promise = new Promise<T>((resolve) => {
		resolveAction = resolve;
	});

	return { promise, resolve: resolveAction };
}

describe("FileEditorRichTextNonCollab", () => {
	test.each(["", "alpha\n"])("queues a private file with its current Markdown: %j", async (text) => {
		vi.useFakeTimers();
		try {
			const pendingUpdate = { _id: "pending_update_1", revision: 7 };
			fetchPrivateFilePendingTextMock.mockResolvedValue({
				_yay: { text, rootKind: "rich_text", pendingUpdate },
			});
			savePrivateFilePendingTextMock.mockResolvedValue({
				_yay: { kind: "queued", runId: "run", activityId: "activity" },
			});
			const onTargetChange = vi.fn();
			renderNonCollabRichEditor({ target: PRIVATE_TARGET, onTargetChange });
			await flushEditorMount();
			expect(fetchPrivateFilePendingTextMock).toHaveBeenCalledWith({
				membershipId: MEMBERSHIP_ID,
				target: PRIVATE_TARGET,
			});
			expect(convexQueryMock).not.toHaveBeenCalled();
			expect(screen.queryByRole("button", { name: "Apply snapshot" })).toBeNull();
			expect(editorHarness.commentCommit).toBeNull();
			expect(threadQueriesMock).not.toHaveBeenCalled();
			if (text) await typeIntoEditor(" beta");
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
				text: text ? "alpha beta\n" : "",
				onUpserted: expect.any(Function),
				watchReviewRun: watchReviewRunMock,
			});
			expect(onTargetChange, "queued work keeps the private file selected").not.toHaveBeenCalled();
			expect(editorHarness.editor?.getMarkdown(), "queued work keeps the current text").toBe(text ? "alpha beta" : "");
			expect(convexActionMock).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	test("stays on the draft while a review run saves it with its new folders", async () => {
		vi.useFakeTimers();
		try {
			fetchPrivateFilePendingTextMock.mockResolvedValue({
				_yay: { text: "alpha\n", rootKind: "rich_text", pendingUpdate: { _id: "pending_update_1", revision: 7 } },
			});
			savePrivateFilePendingTextMock.mockResolvedValue({
				_yay: { kind: "queued", runId: "run", activityId: "activity" },
			});
			const onTargetChange = vi.fn();
			renderNonCollabRichEditor({ target: PRIVATE_TARGET, onTargetChange });
			await flushEditorMount();

			fireEvent.click(screen.getByRole("button", { name: "Save" }));
			await act(async () => {});

			expect(savePrivateFilePendingTextMock).toHaveBeenCalledOnce();
			expect(toast.error).not.toHaveBeenCalled();
			expect(onTargetChange).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	test("keeps a private edit after a stale Save is refused", async () => {
		vi.useFakeTimers();
		try {
			fetchPrivateFilePendingTextMock.mockResolvedValue({
				_yay: { text: "alpha\n", rootKind: "rich_text", pendingUpdate: { _id: "pending_update_1", revision: 7 } },
			});
			savePrivateFilePendingTextMock.mockResolvedValue({ _nay: { message: "This draft changed. Reload it." } });
			const onTargetChange = vi.fn();
			renderNonCollabRichEditor({ target: PRIVATE_TARGET, onTargetChange });
			await flushEditorMount();
			await typeIntoEditor(" beta");
			fireEvent.click(screen.getByRole("button", { name: "Save" }));
			await act(async () => {});
			expect(toast.error).toHaveBeenCalledWith("This draft changed. Reload it.");
			expect(editorHarness.editor?.getMarkdown()).toBe("alpha beta");
			expect(onTargetChange).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	test.each([false, true])(
		"retries with its own private revision and keeps local text when another actor changed it: %s",
		async (anotherActorChanged) => {
			vi.useFakeTimers();
			try {
				fetchPrivateFilePendingTextMock.mockResolvedValue({
					_yay: { text: "alpha\n", rootKind: "rich_text", pendingUpdate: { _id: "pending_update_1", revision: 7 } },
				});
				savePrivateFilePendingTextMock
					.mockImplementationOnce(async (args: { onUpserted?: (revision: number) => void }) => {
						args.onUpserted?.(8);
						return { _nay: { message: "Save the copied media first." } };
					})
					.mockImplementationOnce(
						async (args: { reviewedRevision: number; onUpserted?: (revision: number) => void }) => {
							if (args.reviewedRevision !== (anotherActorChanged ? 9 : 8)) {
								return { _nay: { message: "This draft changed. Reload it." } };
							}
							args.onUpserted?.(9);
							return { _yay: { target: { kind: "saved", id: NODE_ID } } };
						},
					);
				const onTargetChange = vi.fn();
				renderNonCollabRichEditor({ target: PRIVATE_TARGET, onTargetChange });
				await flushEditorMount();
				await typeIntoEditor(" beta");
				const saveButton = screen.getByRole("button", { name: "Save" });
				fireEvent.click(saveButton);
				await act(async () => {});

				expect(toast.error).toHaveBeenCalledWith("Save the copied media first.");
				expect(saveButton.hasAttribute("disabled")).toBe(false);
				expect(editorHarness.editor?.getMarkdown()).toBe("alpha beta");
				expect(onTargetChange).not.toHaveBeenCalled();
				// A fresh read could see someone else's edit. Retry must keep our acknowledged revision.
				fetchPrivateFilePendingTextMock.mockResolvedValue({
					_yay: {
						text: "another edit\n",
						rootKind: "rich_text",
						pendingUpdate: { _id: "pending_update_1", revision: 9 },
					},
				});
				await typeIntoEditor(" gamma");
				fireEvent.click(saveButton);
				await act(async () => {});

				expect(savePrivateFilePendingTextMock.mock.calls.map(([args]) => args.reviewedRevision)).toEqual([7, 8]);
				expect(savePrivateFilePendingTextMock.mock.calls.map(([args]) => args.text)).toEqual([
					"alpha beta\n",
					"alpha beta gamma\n",
				]);
				expect(editorHarness.editor?.getMarkdown()).toBe("alpha beta gamma");
				expect(fetchPrivateFilePendingTextMock).toHaveBeenCalledTimes(1);
				if (anotherActorChanged) {
					expect(toast.error).toHaveBeenLastCalledWith("This draft changed. Reload it.");
					expect(onTargetChange).not.toHaveBeenCalled();
				} else {
					expect(toast.error).toHaveBeenCalledTimes(1);
					expect(onTargetChange).toHaveBeenCalledExactlyOnceWith({ kind: "saved", id: NODE_ID });
				}
			} finally {
				vi.useRealTimers();
			}
		},
	);

	test("keeps an unreadable private file closed", async () => {
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			fetchPrivateFilePendingTextMock.mockResolvedValue({ _nay: { message: "This draft is still preparing." } });
			renderNonCollabRichEditor({ target: PRIVATE_TARGET });
			expect(await screen.findByRole("alert")).toBeTruthy();
			expect(screen.queryByRole("textbox", { name: "File text" })).toBeNull();
			expect(convexQueryMock).not.toHaveBeenCalled();
			expect(savePrivateFilePendingTextMock).not.toHaveBeenCalled();
		} finally {
			consoleErrorSpy.mockRestore();
		}
	});

	test("mounts the loaded text and reports its word count", async () => {
		resolveQueryWithNonCollaborativeContent("alpha beta gamma\n");
		renderNonCollabRichEditor();
		await flushEditorMount();

		expect(convexQueryMock).toHaveBeenCalledWith("get_non_collaborative_file_content", {
			membershipId: MEMBERSHIP_ID,
			nodeId: NODE_ID,
		});
		expect(await screen.findByRole("group", { name: "Rich text editor actions" })).toBeTruthy();
		expect(screen.getByText("3 Words")).toBeTruthy();
	});

	test("turning editing off and on again leaves the editor with the same plugins", async () => {
		resolveQueryWithNonCollaborativeContent("alpha beta\n");
		const view = renderNonCollabRichEditor();
		await flushEditorMount();
		const editor = editorHarness.editor;
		if (!editor) {
			throw new Error("Expected the mounted editor to be captured");
		}

		// The bubble registers its Escape plugin from a timer, so let that timer run before and after each change.
		const setEditable = async (editable: boolean) => {
			view.rerender(
				<FileEditorRichTextNonCollab
					target={{ kind: "saved", id: NODE_ID }}
					privateRequiredParents={[]}
					editable={editable}
					presenceStore={presenceStore}
					commentsPortalHost={null}
					toolbarPortalHost={view.toolbarPortalHost}
				/>,
			);
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		};
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const pluginCount = editor.state.plugins.length;

		// A private draft turns editing off during each Save, so this cycle repeats in the app.
		await setEditable(false);
		// The quote menu stays mounted while the file is read-only.
		expect(editor.state.plugins.length).toBe(pluginCount);
		await setEditable(true);

		expect(editorHarness.editor).toBe(editor);
		expect(editor.state.plugins.length).toBe(pluginCount);
	});

	test("shows the bubble when a pointer selection ends without another selection change", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha beta\n");
			renderNonCollabRichEditor();
			await flushEditorMount();
			const editor = editorHarness.editor;
			if (!editor) throw new Error("Expected the mounted editor to be captured");

			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
				editor.commands.focus();
				await vi.advanceTimersByTimeAsync(50);
			});
			fireEvent.pointerDown(editor.view.dom, { isPrimary: true, pointerType: "mouse", button: 0 });
			await act(async () => {
				editor.commands.setTextSelection({ from: 1, to: 6 });
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(document.querySelector(".FileEditorRichTextBubble-rendered")).toBeNull();

			fireEvent.pointerUp(editor.view.dom, { isPrimary: true, pointerType: "mouse", button: 0 });
			await act(async () => {});
			const bubble = document.querySelector<HTMLElement>(".FileEditorRichTextBubble-rendered");
			expect(bubble?.style.visibility).toBe("visible");
		} finally {
			vi.useRealTimers();
		}
	});

	test("Escape on a bubble button hides the bubble and puts the focus back in the text", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha beta\n");
			renderNonCollabRichEditor();
			await flushEditorMount();
			const editor = editorHarness.editor;
			if (!editor) {
				throw new Error("Expected the mounted editor to be captured");
			}

			// Run listener setup before the focus frame and the 250 ms bubble delay.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			await act(async () => {
				editor.chain().focus().setTextSelection({ from: 1, to: 6 }).run();
				await vi.advanceTimersByTimeAsync(400);
			});
			const bubble = document.querySelector<HTMLElement>(".FileEditorRichTextBubble-rendered");
			if (!bubble) {
				throw new Error("Expected the bubble to show for the selection");
			}

			// The toolbar has a Bold button too, so take the one in the bubble.
			const boldButton = within(bubble).getByRole("button", { name: "Bold (Ctrl+B)" });
			act(() => {
				boldButton.focus();
			});

			fireEvent.keyDown(boldButton, { key: "Escape" });
			// Tiptap moves the focus one frame later.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(50);
			});

			expect(document.querySelector(".FileEditorRichTextBubble-rendered")).toBeNull();
			expect(document.activeElement).toBe(editor.view.dom);
		} finally {
			vi.useRealTimers();
		}
	});

	test("Escape in an open bubble select closes only the select, and the bubble stays", async () => {
		resolveQueryWithNonCollaborativeContent("alpha beta\n");
		renderNonCollabRichEditor();
		await flushEditorMount();
		const editor = editorHarness.editor;
		if (!editor) {
			throw new Error("Expected the mounted editor to be captured");
		}

		// The bubble registers its listeners from a timer. Tiptap shows it 250 ms after the selection changes.
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		await act(async () => {
			editor.chain().focus().setTextSelection({ from: 1, to: 6 }).run();
			await new Promise((resolve) => setTimeout(resolve, 400));
		});
		const bubble = document.querySelector<HTMLElement>(".FileEditorRichTextBubble-rendered");
		if (!bubble) {
			throw new Error("Expected the bubble to show for the selection");
		}

		// The select list has no portal, so it opens inside the bubble surface.
		fireEvent.click(within(bubble).getByRole("combobox", { name: /^Block format:/ }));
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const list = within(bubble).getByRole("listbox");
		expect(list.hasAttribute("data-open")).toBe(true);

		fireEvent.keyDown(list, { key: "Escape" });
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 50));
		});

		// The block format list unmounts while closed.
		expect(within(bubble).queryByRole("listbox")).toBeNull();
		expect(document.querySelector(".FileEditorRichTextBubble-rendered")).not.toBeNull();
	});

	test("an open bubble popover survives losing focus during a document change", async () => {
		resolveQueryWithNonCollaborativeContent("alpha beta\n");
		renderNonCollabRichEditor();
		await flushEditorMount();
		const editor = editorHarness.editor;
		if (!editor) {
			throw new Error("Expected the mounted editor to be captured");
		}

		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		await act(async () => {
			editor.chain().focus().setTextSelection({ from: 1, to: 6 }).run();
			await new Promise((resolve) => setTimeout(resolve, 400));
		});
		const bubble = document.querySelector<HTMLElement>(".FileEditorRichTextBubble-rendered");
		if (!bubble) {
			throw new Error("Expected the bubble to show for the selection");
		}
		fireEvent.click(within(bubble).getByRole("combobox", { name: /^Block format:/ }));
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const list = within(bubble).getByRole("listbox");
		act(() => {
			list.focus();
			// Disabling the comment's Send button drops focus to the page too.
			list.blur();
		});
		expect(document.activeElement).toBe(document.body);
		await act(async () => {
			editor.commands.addComment("thread_new");
			await new Promise((resolve) => setTimeout(resolve, 400));
		});

		expect(list.isConnected, "a pending popover must stay open when its save changes the document").toBe(true);
		expect(list.hasAttribute("data-open")).toBe(true);
	});

	test("a snapshot restore refreshes the comment anchors without waiting for the next edit", async () => {
		resolveQueryWithNonCollaborativeContent(comment_markdown("thread_a", "alpha"));
		renderNonCollabRichEditor();
		await flushEditorMount();
		expect(last_requested_thread_ids()).toEqual(["thread_a"]);

		// The restore already landed on the server, so the editor re-reads the committed text.
		resolveQueryWithNonCollaborativeContent(comment_markdown("thread_b", "beta"));
		fireEvent.click(screen.getByRole("button", { name: "Apply snapshot" }));
		await flushEditorMount();

		// The comments layer is memoized and its props did not change, so only an editor
		// transaction can move it to the restored document. Without one it keeps asking for the
		// threads of the text that was replaced, and every mark renders at the old position.
		expect(screen.getByText("1 Words")).toBeTruthy();
		expect(last_requested_thread_ids()).toEqual(["thread_b"]);
	});

	test("each Save replaces the whole text", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha\n");
			convexActionMock.mockResolvedValue({ _yay: null });

			renderNonCollabRichEditor();
			await flushEditorMount();

			const saveButton = screen.getByRole("button", { name: "Save" });
			expect(saveButton.hasAttribute("disabled")).toBe(true);

			await typeIntoEditor(" beta");
			expect(saveButton.hasAttribute("disabled")).toBe(false);

			fireEvent.click(saveButton);
			await act(async () => {});

			expect(convexActionMock).toHaveBeenCalledWith("replace_file_content", {
				membershipId: MEMBERSHIP_ID,
				nodeId: NODE_ID,
				text: "alpha beta\n",
				requestId: expect.any(String),
			});
			expect(convexActionMock.mock.calls.at(-1)?.[1]).not.toHaveProperty("baseAssetId");
			expect(toast.error).not.toHaveBeenCalled();
			expect(saveButton.hasAttribute("disabled")).toBe(true);

			await typeIntoEditor(" gamma");
			fireEvent.click(saveButton);
			await act(async () => {});
			expect(convexActionMock).toHaveBeenLastCalledWith("replace_file_content", {
				membershipId: MEMBERSHIP_ID,
				nodeId: NODE_ID,
				text: "alpha beta gamma\n",
				requestId: expect.any(String),
			});
			expect(toast.error).not.toHaveBeenCalled();
			expect(saveButton.hasAttribute("disabled")).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	test.each([false, true])("Save retry keeps its request only for the same text: changed %s", async (changed) => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha\n");
			convexActionMock.mockRejectedValueOnce(new Error("Save reply lost")).mockResolvedValue({ _yay: null });
			renderNonCollabRichEditor();
			await flushEditorMount();
			await typeIntoEditor(" beta");
			const saveButton = screen.getByRole("button", { name: "Save" });
			fireEvent.click(saveButton);
			await act(async () => {});
			const firstRequest = convexActionMock.mock.calls[0]?.[1];
			expect(firstRequest?.requestId, "a Save carries a retry identity").toEqual(expect.any(String));
			expect(saveButton.hasAttribute("disabled")).toBe(false);
			if (changed) await typeIntoEditor(" gamma");
			fireEvent.click(saveButton);
			await act(async () => {});
			const retry = convexActionMock.mock.calls[1]?.[1];
			expect(retry?.text).toBe(changed ? "alpha beta gamma\n" : firstRequest.text);
			expect(retry?.requestId === firstRequest.requestId, "only the same submitted text reuses its request").toBe(
				!changed,
			);
			expect(saveButton.hasAttribute("disabled")).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	test("an unnamed Save refusal shows the refusal and keeps the text in the editor", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha\n");
			convexActionMock.mockResolvedValue({ _nay: { message: "Failed to save the file." } });

			renderNonCollabRichEditor();
			await flushEditorMount();

			const saveButton = screen.getByRole("button", { name: "Save" });
			await typeIntoEditor(" beta");
			fireEvent.click(saveButton);
			await act(async () => {});

			// The refusal must be visible, and Save must stay armed: the text is still only local.
			// Only a read-only, Trash or permission refusal moves the text to Unsaved text.
			expect(toast.error).toHaveBeenCalledWith("Failed to save the file.");
			expect(saveButton.hasAttribute("disabled")).toBe(false);
			expect(screen.getByText("2 Words")).toBeTruthy();
		} finally {
			vi.useRealTimers();
		}
	});

	test("after a Save refused in Trash, the next Save sends only new edits on the saved text", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha\n");
			convexActionMock
				.mockResolvedValueOnce({ _nay: { name: "in_trash", message: '"a.md" is in Trash. Restore it first.' } })
				.mockResolvedValue({ _yay: null });

			renderNonCollabRichEditor();
			await flushEditorMount();

			const saveButton = screen.getByRole("button", { name: "Save" });
			await typeIntoEditor(" refused");
			fireEvent.click(saveButton);
			await act(async () => {});
			expect(files_unsaved_text_get_snapshot()).toEqual([
				expect.objectContaining({ text: "alpha refused\n", reason: "in_trash" }),
			]);

			// The file was restored in another tab. The member types again and saves.
			await typeIntoEditor(" new");
			fireEvent.click(saveButton);
			await act(async () => {});
			expect(convexActionMock.mock.calls.at(-1)?.[1]?.text, "the refused text is not sent again").toBe("alpha new\n");
		} finally {
			vi.useRealTimers();
		}
	});

	test("warns about the reformat only while the serializer would rewrite the stored bytes", async () => {
		// An indent before the heading marker: the serializer drops it, so the first save rewrites
		// a line the member never touched.
		resolveQueryWithNonCollaborativeContent("  # Title\n");
		renderNonCollabRichEditor();
		await flushEditorMount();

		expect(screen.getByText("Saving from the rich editor will reformat this file's Markdown.")).toBeTruthy();
	});

	test("no reformat warning when the stored bytes already match the serializer", async () => {
		resolveQueryWithNonCollaborativeContent("alpha\n");
		renderNonCollabRichEditor();
		await flushEditorMount();

		expect(screen.queryByText("Saving from the rich editor will reformat this file's Markdown.")).toBeNull();
	});

	test("keeps the full draft when the editor closes on unsaved changes", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha\n");
			const { unmount } = renderNonCollabRichEditor();
			await flushEditorMount();

			await typeIntoEditor(" beta");
			unmount();

			expect(files_unsaved_text_get_snapshot().map((capture) => capture.text)).toEqual(["alpha beta\n"]);
		} finally {
			vi.useRealTimers();
		}
	});

	test("the comment gate opens only while the editor is clean", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha\n");
			renderNonCollabRichEditor();
			await flushEditorMount();

			expect(editorHarness.commentCommit?.disabledReason).toBeNull();

			// A comment saves the whole file, so unsaved typing would be published with it.
			await typeIntoEditor(" beta");
			expect(editorHarness.commentCommit?.disabledReason).toBe("Save your changes before adding a comment.");
		} finally {
			vi.useRealTimers();
		}
	});

	test("committing a comment saves the file with the mark in it", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha\n");
			convexActionMock.mockResolvedValue({ _yay: null });

			renderNonCollabRichEditor();
			await flushEditorMount();

			addCommentMarkOnFirstWord("thread_new");

			let committed: boolean | undefined = undefined;
			await act(async () => {
				committed = await editorHarness.commentCommit?.commit();
			});

			expect(committed).toBe(true);
			expect(convexActionMock).toHaveBeenCalledWith("replace_file_content", {
				membershipId: MEMBERSHIP_ID,
				nodeId: NODE_ID,
				text: comment_markdown("thread_new", "alpha"),
				requestId: expect.any(String),
			});
			expect(convexActionMock.mock.calls.at(-1)?.[1]).not.toHaveProperty("baseAssetId");
			expect(toast.error).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	test("a comment saves the open text without re-reading another member's save", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha\n");
			renderNonCollabRichEditor();
			await flushEditorMount();

			addCommentMarkOnFirstWord("thread_new");

			// A later read would return the other member's text, but this comment saves the open text.
			convexActionMock.mockResolvedValue({ _yay: null });
			resolveQueryWithNonCollaborativeContent("alpha\n\nbeta\n");

			let committed: boolean | undefined = undefined;
			await act(async () => {
				committed = await editorHarness.commentCommit?.commit();
			});

			expect(committed).toBe(true);
			expect(convexActionMock).toHaveBeenCalledExactlyOnceWith("replace_file_content", {
				membershipId: MEMBERSHIP_ID,
				nodeId: NODE_ID,
				text: comment_markdown("thread_new", "alpha"),
				requestId: expect.any(String),
			});
			expect(convexQueryMock).toHaveBeenCalledTimes(1);
			expect(toast.info).not.toHaveBeenCalled();
			expect(toast.error).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	test("typing while a comment saves stays unsaved after the comment succeeds", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha\n");
			renderNonCollabRichEditor();
			await flushEditorMount();

			addCommentMarkOnFirstWord("thread_new");

			const saveAction = createDeferredAction<{ _yay: null }>();
			convexActionMock.mockReturnValueOnce(saveAction.promise);

			let committed: boolean | undefined = undefined;
			const commitCall = editorHarness.commentCommit?.commit().then((result) => {
				committed = result;
			});

			// Typing lands after the comment save captured the text.
			await typeIntoEditor(" gamma");
			saveAction.resolve({ _yay: null });
			await act(async () => {
				await commitCall;
			});

			expect(committed).toBe(true);
			expect(convexActionMock).toHaveBeenCalledExactlyOnceWith("replace_file_content", {
				membershipId: MEMBERSHIP_ID,
				nodeId: NODE_ID,
				text: comment_markdown("thread_new", "alpha"),
				requestId: expect.any(String),
			});
			expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(false);
			expect(screen.getByText("2 Words")).toBeTruthy();
			expect(toast.error).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	test("a refused comment save reports failure without re-reading or retrying", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha\n");
			convexActionMock.mockResolvedValue({ _nay: { message: "This file is read-only." } });
			renderNonCollabRichEditor();
			await flushEditorMount();
			addCommentMarkOnFirstWord("thread_new");

			let committed: boolean | undefined = undefined;
			await act(async () => {
				committed = await editorHarness.commentCommit?.commit();
			});

			// The comment tool uses false to remove the new mark and keep the composer open.
			expect(committed).toBe(false);
			expect(toast.error).toHaveBeenCalledWith("This file is read-only.");
			expect(convexActionMock).toHaveBeenCalledTimes(1);
			expect(convexQueryMock).toHaveBeenCalledTimes(1);
			expect(screen.getByText("1 Words")).toBeTruthy();
		} finally {
			vi.useRealTimers();
		}
	});

	test("no warning when the editor closes right after a successful Save", async () => {
		vi.useFakeTimers();
		try {
			resolveQueryWithNonCollaborativeContent("alpha\n");
			convexActionMock.mockResolvedValue({ _yay: null });

			const { unmount } = renderNonCollabRichEditor();
			await flushEditorMount();

			await typeIntoEditor(" beta");
			fireEvent.click(screen.getByRole("button", { name: "Save" }));
			await act(async () => {});
			unmount();

			expect(toast.warning).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});

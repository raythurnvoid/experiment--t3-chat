import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionArgs } from "convex/server";
import { ConvexError, convexToJson } from "convex/values";
import { useRef, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { app_convex_api, type app_convex_Id } from "@/lib/app-convex-client.ts";
import { AppTenantProvider } from "@/lib/app-tenant-context.tsx";
import { files_tree_stream_args } from "@/lib/files-tree-context.tsx";
import type { files_DirectoryView, files_SavedStream } from "../../../shared/files.ts";
import {
	FilesNodePicker,
	type FilesNodePicker_Pickable,
	type FilesNodePicker_Ref,
	type FilesNodePicker_Row,
} from "./files-node-picker.tsx";

vi.mock("@/components/files/files-clipboard.tsx", () => ({
	FilesClipboardProvider: (props: { children: ReactNode }) => props.children,
}));

vi.mock("@/lib/app-channels-context.tsx", () => ({
	AppChannelsProvider: (props: { children: ReactNode }) => props.children,
}));

// Skip the query cache, so one test's queries do not stay for the next.
vi.mock("@/hooks/convex-hooks.ts", async (importOriginal) => {
	const { useQueries, useQuery } = await import("convex/react");
	return {
		...(await importOriginal<typeof import("@/hooks/convex-hooks.ts")>()),
		useCachedQueries: useQueries,
		useCachedQuery: useQuery,
	};
});

// happy-dom does not implement scrollIntoView; the picker calls it on the active row.
Element.prototype.scrollIntoView = vi.fn();

const MEMBERSHIP_ID = "membership_1";
const EMPTY_PAGE = { page: [], isDone: true, continueCursor: "" };
const NORMAL_STREAM: files_SavedStream = { kind: "normal", generation: 0 };

const results = new Map<string, unknown>();
const listeners = new Map<string, Set<() => void>>();
const subscriptions: Array<{ name: string; args: Record<string, unknown> }> = [];
let client: ConvexReactClient;

/**
 * Key one watched query by its name, its args, and its page cursor. The pagination session id and
 * page size change between runs, so they are left out.
 */
function watch_key(name: string, args: Record<string, unknown>) {
	const { paginationOpts, ...rest } = args as { paginationOpts?: { cursor: string | null } };
	// Match Convex's field order, including nested args.
	return JSON.stringify(convexToJson({ name, ...rest, cursor: paginationOpts?.cursor }));
}

function tree_row(args: { id: string; parentId: string; kind: "file" | "folder"; contentType?: string }) {
	const { id, parentId, kind, contentType = null } = args;
	const parentPath = parentId === "root" ? "" : `/${parentId}`;
	return {
		_id: id,
		parentId,
		name: id,
		path: `${parentPath}/${id}`,
		kind,
		contentType,
		archiveOperationId: null,
		locked: false,
	};
}

/**
 * Answer normal and cohort streams of one folder, with their restricted twins.
 */
function set_folder(args: {
	parentId: string;
	folders?: Array<ReturnType<typeof tree_row>>;
	files?: Array<ReturnType<typeof tree_row>>;
	cohortFolders?: Array<ReturnType<typeof tree_row>>;
	cohortFiles?: Array<ReturnType<typeof tree_row>>;
	directoryView?: files_DirectoryView;
	/**
	 * Folders the user cannot open, in the twin of the folders stream.
	 */
	lockedFolders?: Array<ReturnType<typeof tree_row>>;
	/**
	 * The open files stream is not done after its first page, and this is its second page.
	 */
	nextFiles?: Array<ReturnType<typeof tree_row>>;
}) {
	const {
		parentId,
		folders = [],
		files = [],
		cohortFolders = [],
		cohortFiles = [],
		directoryView = null,
		lockedFolders = [],
		nextFiles,
	} = args;
	for (const stream of ["normal", "cohort"] as const)
		for (const kind of ["folder", "file"] as const) {
			const streamArgs = files_tree_stream_args({
				membershipId: MEMBERSHIP_ID as app_convex_Id<"organizations_workspaces_users">,
				folderId: parentId as app_convex_Id<"files_nodes">,
				kind,
				stream,
				pageView: stream === "cohort" ? directoryView : undefined,
			});
			const children = getFunctionName(app_convex_api.files_tree.list_tree_children);
			const rows =
				stream === "normal" ? { folder: folders, file: files } : { folder: cohortFolders, file: cohortFiles };
			const page = rows[kind];
			const hasNext = stream === "normal" && kind === "file" && nextFiles !== undefined;
			results.set(watch_key(children, { ...streamArgs.children(false), paginationOpts: { cursor: null } }), {
				page,
				isDone: !hasNext,
				continueCursor: hasNext ? "next" : "",
				directoryView,
			});
			if (hasNext) {
				results.set(
					watch_key(children, {
						...streamArgs.children(false),
						pageView: directoryView,
						paginationOpts: { cursor: "next" },
					}),
					{
						...EMPTY_PAGE,
						page: nextFiles,
						directoryView,
					},
				);
			}
			results.set(watch_key(children, { ...streamArgs.children(true), paginationOpts: { cursor: null } }), {
				...EMPTY_PAGE,
				page: stream === "normal" && kind === "folder" ? lockedFolders.map((row) => ({ ...row, locked: true })) : [],
				directoryView,
			});
		}
}

function set_shared_roots(rows: Array<ReturnType<typeof tree_row>>, general = true) {
	results.set(
		watch_key(getFunctionName(app_convex_api.files_tree.list_my_spaces), {
			membershipId: MEMBERSHIP_ID,
			paginationOpts: { cursor: null },
		}),
		{ ...EMPTY_PAGE, page: rows, general, total: rows.length + Number(general) },
	);
}

/**
 * Answer the workspace view: no Move, or a Move with the given cohort.
 */
function set_move_view(cohortId: string | null) {
	results.set(
		watch_key(getFunctionName(app_convex_api.files_tree.get_workspace_move_view), { membershipId: MEMBERSHIP_ID }),
		{
			generation: cohortId === null ? 0 : `${cohortId}:after:to_normal`,
			searchGeneration: 1,
			cohortId,
			view: cohortId === null ? null : "after",
		},
	);
}

function set_folder_path(path: string, nodeId: string) {
	results.set(
		watch_key(getFunctionName(app_convex_api.files_nodes.get_authorized_by_path), {
			membershipId: MEMBERSHIP_ID,
			path,
		}),
		{ nodeId, name: nodeId, kind: "folder", assetId: null },
	);
}

const onPick = vi.fn<(row: FilesNodePicker_Row) => void>();

/**
 * A text field that keeps focus and forwards its keys to the picker, like the mention popup.
 */
function PickerHarness(props: {
	initialQuery: string;
	getPickable?: (row: FilesNodePicker_Row) => FilesNodePicker_Pickable;
}) {
	const { initialQuery, getPickable } = props;
	const [query, setQuery] = useState(initialQuery);
	const [owner, setOwner] = useState<HTMLInputElement | null>(null);
	const pickerRef = useRef<FilesNodePicker_Ref>(null);

	return (
		<ConvexProvider client={client}>
			<AppTenantProvider
				userId={"user_1" as app_convex_Id<"users">}
				membershipId={MEMBERSHIP_ID as app_convex_Id<"organizations_workspaces_users">}
				workspaceId={"workspace_1" as app_convex_Id<"organizations_workspaces">}
				workspaceName="home"
				organizationId={"organization_1" as app_convex_Id<"organizations">}
				organizationName="team"
			>
				<input
					ref={setOwner}
					aria-label="Find a file"
					value={query}
					onChange={(event) => setQuery(event.currentTarget.value)}
					onKeyDown={(event) => {
						if (pickerRef.current?.onKeyDown(event.nativeEvent)) event.preventDefault();
					}}
				/>
				{owner && (
					<FilesNodePicker
						ref={pickerRef}
						variant="listbox"
						aria-label="Files"
						ownerElement={owner}
						query={query}
						select="file"
						folderRow={null}
						getPickable={getPickable}
						onPick={onPick}
						clearQuery={() => setQuery("")}
					/>
				)}
			</AppTenantProvider>
		</ConvexProvider>
	);
}

function option_names() {
	return screen.queryAllByRole("option").map((option) => option.textContent);
}

beforeEach(() => {
	results.clear();
	listeners.clear();
	subscriptions.length = 0;
	set_move_view(null);
	set_shared_roots([]);
	onPick.mockReset();
	client = new ConvexReactClient("https://picker-test.convex.cloud");
	// Keep the real pagination and subscription hooks. Only replace the server watches.
	vi.spyOn(client, "watchQuery").mockImplementation((query, args?, _options?) => {
		const key = watch_key(getFunctionName(query), args as Record<string, unknown>);
		return {
			onUpdate: (notify) => {
				subscriptions.push({ name: getFunctionName(query), args: args as Record<string, unknown> });
				const callbacks = listeners.get(key) ?? new Set<() => void>();
				callbacks.add(notify);
				listeners.set(key, callbacks);
				return () => {
					callbacks.delete(notify);
				};
			},
			localQueryResult: () =>
				(results.get(key) ?? (key.includes('"exact_name"') ? EMPTY_PAGE : results.get(key))) as never,
			localQueryLogs: () => undefined,
			journal: () => undefined,
		};
	});
});

afterEach(async () => {
	cleanup();
	await client.close();
	vi.restoreAllMocks();
});

describe("FilesNodePicker", () => {
	test("a locked path says you don't have access", async () => {
		const pathArgs = { membershipId: MEMBERSHIP_ID, path: "/team" };
		results.set(watch_key(getFunctionName(app_convex_api.files_nodes.get_authorized_by_path), pathArgs), null);
		results.set(
			watch_key(getFunctionName(app_convex_api.files_nodes.get_path_access_for_membership), pathArgs),
			"locked",
		);
		render(<PickerHarness initialQuery="team/" />);

		expect(await screen.findByText("You don't have access to /team.")).toBeTruthy();
	});

	test("browses one folder at a time, folders first, and a folder row opens the folder", async () => {
		set_folder({
			parentId: "root",
			folders: [tree_row({ id: "docs", parentId: "root", kind: "folder" })],
			files: [tree_row({ id: "readme.md", parentId: "root", kind: "file" })],
		});
		set_shared_roots([]);
		set_folder_path("/docs", "docs");
		set_folder({ parentId: "docs", files: [tree_row({ id: "api.md", parentId: "docs", kind: "file" })] });
		render(<PickerHarness initialQuery="" />);

		await waitFor(() => expect(option_names()).toEqual(["docs", "readme.md"]));
		fireEvent.click(screen.getByRole("option", { name: "docs" }));

		await waitFor(() => expect(option_names()).toEqual(["api.md"]));
		expect(onPick, "a folder row opens the folder in a file picker").not.toHaveBeenCalled();
		expect(screen.getByRole("status").textContent).toBe("Opened /docs");
		const breadcrumb = screen.getByRole("navigation", { name: "Folder path" });
		fireEvent.click(within(breadcrumb).getByRole("button", { name: "/" }));
		await waitFor(() => expect(option_names()).toEqual(["docs", "readme.md"]));
	});

	test("text with no slash searches names inside the opened folder", async () => {
		set_folder({ parentId: "root", folders: [tree_row({ id: "docs", parentId: "root", kind: "folder" })] });
		set_shared_roots([]);
		set_folder_path("/docs", "docs");
		set_folder({ parentId: "docs" });
		results.set(
			watch_key(getFunctionName(app_convex_api.files_nodes.search_saved), {
				membershipId: MEMBERSHIP_ID,
				clause: { kind: "name", text: "ap" },
				folderPath: "/docs",
				savedStream: NORMAL_STREAM,
				searchGeneration: 1,
				paginationOpts: { cursor: null },
			}),
			{
				...EMPTY_PAGE,
				page: [{ kind: "file", nodeId: "api", path: "/docs/api.md", contentType: "text/markdown" }],
			},
		);
		render(<PickerHarness initialQuery="" />);

		fireEvent.click(await screen.findByRole("option", { name: "docs" }));
		await screen.findByText("This folder is empty");
		fireEvent.change(screen.getByRole("textbox", { name: "Find a file" }), { target: { value: "ap" } });

		const option = await screen.findByRole("option", { name: /api.md/ });
		expect(option.textContent, "the search stays in the opened folder").toBe("api.md/docs/");
	});

	test("searches names inside the folder typed before the last slash", async () => {
		results.set(
			watch_key(getFunctionName(app_convex_api.files_nodes.search_saved), {
				membershipId: MEMBERSHIP_ID,
				clause: { kind: "name", text: "na" },
				folderPath: "/a/b",
				savedStream: NORMAL_STREAM,
				searchGeneration: 1,
				paginationOpts: { cursor: null },
			}),
			{
				...EMPTY_PAGE,
				page: [{ kind: "file", nodeId: "names", path: "/a/b/names.md", contentType: "text/markdown", locked: false }],
			},
		);
		render(<PickerHarness initialQuery="/a/b/na" />);

		const option = await screen.findByRole("option", { name: /names\.md/ });
		expect(option.textContent, "a search row shows its folder").toBe("names.md/a/b/");
		fireEvent.keyDown(screen.getByRole("textbox", { name: "Find a file" }), { key: "Enter" });
		expect(onPick).toHaveBeenCalledWith({
			nodeId: "names",
			name: "names.md",
			path: "/a/b/names.md",
			kind: "file",
			contentType: "text/markdown",
			locked: false,
		});
	});

	test("during a Move, searches the normal rows and the Move view, each row once", async () => {
		set_move_view("cohort_1");
		const search_key = (savedStream: files_SavedStream) =>
			watch_key(getFunctionName(app_convex_api.files_nodes.search_saved), {
				membershipId: MEMBERSHIP_ID,
				savedStream,
				searchGeneration: 1,
				clause: { kind: "name", text: "notes" },
				paginationOpts: { cursor: null },
			});
		const row = (path: string) => ({ kind: "file", nodeId: path, path, contentType: "text/markdown" });
		results.set(search_key({ kind: "normal", generation: "cohort_1:after:to_normal" }), {
			...EMPTY_PAGE,
			page: [row("/notes.md")],
		});
		results.set(
			search_key({
				kind: "cohort",
				cohortId: "cohort_1" as app_convex_Id<"files_move_cohorts">,
				view: "after",
				generation: "cohort_1:after:to_normal",
			}),
			{
				...EMPTY_PAGE,
				page: [row("/notes.md"), row("/moved/notes-2.md")],
			},
		);
		render(<PickerHarness initialQuery="notes" />);

		await waitFor(() => expect(option_names()).toEqual(["notes.md/", "notes-2.md/moved/"]));
	});

	test.each(["before", "after"] as const)(
		"searches both saved Move streams in the %s view and pages each one",
		async (view) => {
			const folderPath = view === "before" ? "/source" : "/destination";
			const generation = `cohort_1:${view}:${view === "before" ? "to_cohort" : "to_normal"}`;
			results.set(
				watch_key(getFunctionName(app_convex_api.files_tree.get_workspace_move_view), { membershipId: MEMBERSHIP_ID }),
				{ cohortId: "cohort_1", view, generation, searchGeneration: 11 },
			);
			const searchArgs = {
				membershipId: MEMBERSHIP_ID,
				clause: { kind: "name", text: "note" },
				folderPath,
				searchGeneration: 11,
			};
			const normal = { kind: "normal", generation };
			const cohort = { kind: "cohort", cohortId: "cohort_1", view, generation };
			const normalRow = {
				kind: "file",
				nodeId: "normal",
				path: `${folderPath}/note-normal.md`,
				contentType: "text/markdown",
			};
			for (const [savedStream, rows, cursor, nextRow] of [
				[
					normal,
					[normalRow],
					"normal-next",
					{ ...normalRow, nodeId: "normal-next", path: `${folderPath}/note-normal-next.md` },
				],
				[
					cohort,
					[normalRow, { ...normalRow, nodeId: "moving", path: `${folderPath}/note-moving.md` }],
					"cohort-next",
					{ ...normalRow, nodeId: "moving-next", path: `${folderPath}/note-moving-next.md` },
				],
			] as const) {
				results.set(
					watch_key(getFunctionName(app_convex_api.files_nodes.search_saved), {
						...searchArgs,
						savedStream,
						paginationOpts: { cursor: null },
					}),
					{ page: rows, isDone: false, continueCursor: cursor },
				);
				results.set(
					watch_key(getFunctionName(app_convex_api.files_nodes.search_saved), {
						...searchArgs,
						savedStream,
						paginationOpts: { cursor },
					}),
					{ ...EMPTY_PAGE, page: [nextRow] },
				);
			}
			render(<PickerHarness initialQuery={`${folderPath}/note`} />);

			await waitFor(() =>
				expect(option_names(), "the selected Move row appears once in the current view").toEqual([
					`note-normal.md${folderPath}/`,
					`note-moving.md${folderPath}/`,
					"Show more",
				]),
			);
			fireEvent.click(screen.getByRole("option", { name: "Show more" }));
			await waitFor(() =>
				expect(option_names(), "Show more loads the next page of both saved streams").toEqual([
					`note-normal.md${folderPath}/`,
					`note-normal-next.md${folderPath}/`,
					`note-moving.md${folderPath}/`,
					`note-moving-next.md${folderPath}/`,
				]),
			);
			const searches = vi
				.mocked(client)
				.watchQuery.mock.calls.filter(
					([query]) => getFunctionName(query) === getFunctionName(app_convex_api.files_nodes.search_saved),
				)
				.map(([, args]) => args);
			for (const [savedStream, cursor] of [
				[normal, "normal-next"],
				[cohort, "cohort-next"],
			] as const) {
				expect(searches, "each pager uses the current Move and search generations").toContainEqual({
					...searchArgs,
					savedStream,
					paginationOpts: expect.objectContaining({ cursor, numItems: 50 }),
				});
			}
		},
	);

	test("waits for the Move view before starting a saved search", () => {
		results.delete(
			watch_key(getFunctionName(app_convex_api.files_tree.get_workspace_move_view), { membershipId: MEMBERSHIP_ID }),
		);
		render(<PickerHarness initialQuery="note" />);

		expect(screen.getByText("Loading…")).toBeTruthy();
		expect(
			vi
				.mocked(client)
				.watchQuery.mock.calls.some(
					([query]) => getFunctionName(query) === getFunctionName(app_convex_api.files_nodes.search_saved),
				),
			"both saved search pagers wait for their source",
		).toBe(false);
	});

	test("reaches a disabled row by keyboard and announces its reason on Enter", async () => {
		set_folder({
			parentId: "root",
			files: [
				tree_row({ id: "cover.png", parentId: "root", kind: "file", contentType: "image/png" }),
				tree_row({ id: "notes.txt", parentId: "root", kind: "file", contentType: "text/plain" }),
			],
		});
		set_shared_roots([]);
		render(
			<PickerHarness
				initialQuery=""
				getPickable={(row) =>
					row.contentType?.startsWith("image/") ? { ok: true } : { ok: false, reason: "Not an image or video" }
				}
			/>,
		);

		const disabledOption = await screen.findByRole("option", { name: "notes.txt" });
		expect(disabledOption.getAttribute("aria-disabled")).toBe("true");
		expect(document.getElementById(disabledOption.getAttribute("aria-describedby")!)?.textContent).toBe(
			"Not an image or video",
		);

		const textbox = screen.getByRole("textbox", { name: "Find a file" });
		fireEvent.keyDown(textbox, { key: "ArrowDown" });
		expect(textbox.getAttribute("aria-activedescendant"), "the arrow keys reach a disabled row").toBe(
			disabledOption.id,
		);
		fireEvent.keyDown(textbox, { key: "Enter" });
		expect(onPick).not.toHaveBeenCalled();
		const status = screen.getByRole("status");
		expect(status.textContent).toBe("Not an image or video");

		// A screen reader reads a live region again only when its content changes.
		const firstMessage = status.firstChild;
		fireEvent.keyDown(textbox, { key: "Enter" });
		expect(status.firstChild, "a second Enter puts the reason in a new node").not.toBe(firstMessage);
		expect(status.textContent).toBe("Not an image or video");
	});

	test("a locked folder cannot be picked", async () => {
		set_folder({
			parentId: "root",
			folders: [tree_row({ id: "docs", parentId: "root", kind: "folder" })],
			lockedFolders: [tree_row({ id: "team", parentId: "root", kind: "folder" })],
		});
		set_shared_roots([]);
		render(<PickerHarness initialQuery="" />);

		const lockedOption = await screen.findByRole("option", { name: "team" });
		await waitFor(() => expect(option_names()).toEqual(["docs", "teamYou don't have access to this folder."]));
		expect(lockedOption.getAttribute("aria-disabled")).toBe("true");
		expect(document.getElementById(lockedOption.getAttribute("aria-describedby")!)?.textContent).toBe(
			"You don't have access to this folder.",
		);

		fireEvent.click(lockedOption);
		expect(screen.getByRole("status").textContent, "a locked folder does not open").toBe(
			"You don't have access to this folder.",
		);
		expect(screen.getByRole("navigation", { name: "Folder path" }).textContent).toBe("/");
	});

	test("Enter that confirms IME text does not pick a row", async () => {
		set_folder({ parentId: "root", files: [tree_row({ id: "notes.md", parentId: "root", kind: "file" })] });
		set_shared_roots([]);
		render(<PickerHarness initialQuery="" />);

		await screen.findByRole("option", { name: "notes.md" });
		fireEvent.keyDown(screen.getByRole("textbox", { name: "Find a file" }), { key: "Enter", isComposing: true });
		expect(onPick, "the IME takes this Enter").not.toHaveBeenCalled();
	});

	test("a guest finds a file without typing the space and loses it with access", async () => {
		set_shared_roots([tree_row({ id: "team", parentId: "root", kind: "folder" })], false);
		results.set(
			watch_key(getFunctionName(app_convex_api.files_nodes.search_saved), {
				membershipId: MEMBERSHIP_ID,
				savedStream: NORMAL_STREAM,
				searchGeneration: 1,
				folderPath: "/team",
				clause: { kind: "name", text: "notes" },
				paginationOpts: { cursor: null },
			}),
			{
				...EMPTY_PAGE,
				page: [{ kind: "file", nodeId: "notes", path: "/team/notes.md", contentType: "text/markdown" }],
			},
		);
		render(<PickerHarness initialQuery="notes" />);
		await screen.findByRole("option", { name: /notes.md/ });
		fireEvent.change(screen.getByRole("textbox", { name: "Find a file" }), { target: { value: "notes " } });
		expect(option_names()).toEqual(["notes.md/team/"]);
		act(() => {
			set_shared_roots([], false);
			for (const [key, callbacks] of listeners)
				if (key.includes("list_my_spaces")) callbacks.forEach((notify) => notify());
		});
		await waitFor(() => expect(option_names()).toEqual([]));
	});

	test("at the root, a member without workspace read sees only the shared roots", async () => {
		// `list_tree_children` refuses the root to this member with an empty, done page.
		set_folder({ parentId: "root" });
		set_shared_roots([tree_row({ id: "team", parentId: "root", kind: "folder" })], false);
		render(<PickerHarness initialQuery="" />);

		const group = await screen.findByRole("group", { name: "My spaces" });
		expect(
			within(group)
				.getAllByRole("option")
				.map((option) => option.textContent),
		).toEqual(["team"]);
		expect(option_names()).toEqual(["team"]);
		expect(screen.queryByText("This folder is empty")).toBeNull();
	});

	test.each(["before", "after"] as const)(
		"browses matching normal and cohort directory streams in the %s view",
		async (view) => {
			const directoryView = { cohortId: "cohort_1" as app_convex_Id<"files_move_cohorts">, view };
			set_folder({
				parentId: "root",
				directoryView,
				files: [tree_row({ id: "a.md", parentId: "root", kind: "file" })],
				cohortFiles: [tree_row({ id: "b.md", parentId: "root", kind: "file" })],
			});
			results.delete(
				watch_key(getFunctionName(app_convex_api.files_tree.get_workspace_move_view), { membershipId: MEMBERSHIP_ID }),
			);
			render(<PickerHarness initialQuery="" />);

			await waitFor(() =>
				expect(option_names(), "matching directory streams show without a workspace view answer").toEqual([
					"a.md",
					"b.md",
				]),
			);
		},
	);

	test("keeps the requested pages and displayed rows through a local directory reset", async () => {
		const before: files_DirectoryView = { cohortId: "cohort_1" as app_convex_Id<"files_move_cohorts">, view: "before" };
		const after: files_DirectoryView = { ...before, view: "after" };
		const files = Array.from({ length: 100 }, (_, index) =>
			tree_row({ id: `${String(index).padStart(3, "0")}.md`, parentId: "root", kind: "file" }),
		);
		const afterFiles = [...files.slice(0, 99), tree_row({ id: "099-moved.md", parentId: "root", kind: "file" })];
		set_folder({ parentId: "root", directoryView: before, files: files.slice(0, 50), nextFiles: files.slice(50) });
		results.delete(
			watch_key(getFunctionName(app_convex_api.files_tree.get_workspace_move_view), { membershipId: MEMBERSHIP_ID }),
		);
		render(<PickerHarness initialQuery="" />);
		await screen.findByRole("option", { name: "Show more" });
		fireEvent.click(screen.getByRole("option", { name: "Show more" }));
		await waitFor(() => expect(option_names()).toEqual(files.map((file) => file.name)));
		const children = getFunctionName(app_convex_api.files_tree.list_tree_children);
		const directoryCalls = () =>
			vi
				.mocked(client)
				.watchQuery.mock.calls.filter(([query]) => getFunctionName(query) === children)
				.map(([, args]) => args as FunctionArgs<typeof app_convex_api.files_tree.list_tree_children>);
		const oldFirst = directoryCalls().find(
			(args) =>
				args.stream === "normal" && args.kind === "file" && !args.restricted && args.paginationOpts.cursor === null,
		)!;
		const streamArgs = files_tree_stream_args({
			membershipId: MEMBERSHIP_ID as app_convex_Id<"organizations_workspaces_users">,
			folderId: "root",
			kind: "file",
			stream: "normal",
		});
		const refillKey = watch_key(children, {
			...streamArgs.children(false),
			pageView: after,
			paginationOpts: { cursor: "next" },
		});
		act(() => {
			set_folder({
				parentId: "root",
				directoryView: after,
				files: afterFiles.slice(0, 50),
				nextFiles: afterFiles.slice(50),
			});
			results.delete(refillKey);
			for (const callbacks of listeners.values()) for (const notify of [...callbacks]) notify();
		});
		await waitFor(() =>
			expect(
				directoryCalls().some(
					(args) =>
						args.stream === "normal" &&
						args.kind === "file" &&
						!args.restricted &&
						args.paginationOpts.cursor === null &&
						args.paginationOpts.id !== oldFirst.paginationOpts.id,
				),
				"mismatched directory pages start a new picker pagination session",
			).toBe(true),
		);
		expect(option_names(), "the picker keeps every displayed row while its requested extent refills").toEqual(
			files.map((file) => file.name),
		);
		expect(
			screen.queryByRole("option", { name: "Show more" }),
			"a reset does not settle with only its first page",
		).toBeNull();
		expect(
			directoryCalls().some(
				(args) =>
					args.stream === "normal" &&
					args.kind === "file" &&
					args.paginationOpts.cursor === "next" &&
					JSON.stringify(args.pageView) === JSON.stringify(after),
			),
			"the picker refills the requested next page with the new directory tag",
		).toBe(true);
		act(() => {
			results.set(refillKey, { ...EMPTY_PAGE, page: afterFiles.slice(50), directoryView: after });
			listeners.get(refillKey)?.forEach((notify) => notify());
		});
		await waitFor(() =>
			expect(option_names(), "the complete new view replaces the held rows").toEqual(
				afterFiles.map((file) => file.name),
			),
		);
		expect(screen.queryByRole("option", { name: "Show more" })).toBeNull();
	});

	test("keeps Show more rows when a Move puts them in an earlier cohort stream", async () => {
		const files = Array.from({ length: 100 }, (_, index) =>
			tree_row({ id: `b-${String(index).padStart(3, "0")}.md`, parentId: "root", kind: "file" }),
		);
		const afterFiles = [{ ...files[99]!, name: "a-moved.md", path: "/a-moved.md" }, ...files.slice(0, 99)];
		set_folder({ parentId: "root", files: files.slice(0, 50), nextFiles: files.slice(50) });
		render(<PickerHarness initialQuery="" />);
		await screen.findByRole("option", { name: "Show more" });
		fireEvent.click(screen.getByRole("option", { name: "Show more" }));
		await waitFor(() => expect(option_names()).toEqual(files.map((file) => file.name)));

		const directoryView: files_DirectoryView = {
			cohortId: "cohort_1" as app_convex_Id<"files_move_cohorts">,
			view: "after",
		};
		const children = getFunctionName(app_convex_api.files_tree.list_tree_children);
		const normalArgs = files_tree_stream_args({
			membershipId: MEMBERSHIP_ID as app_convex_Id<"organizations_workspaces_users">,
			folderId: "root",
			kind: "file",
			stream: "normal",
		}).children(false);
		const cohortArgs = { ...normalArgs, stream: "cohort", pageView: directoryView };
		const oldNextKey = watch_key(children, { ...normalArgs, pageView: null, paginationOpts: { cursor: "next" } });
		const refillKey = watch_key(children, {
			...cohortArgs,
			paginationOpts: { cursor: "cohort-next" },
		});
		const subscriptionCount = subscriptions.length;
		act(() => {
			set_folder({ parentId: "root", directoryView });
			// The old normal continuation still pins the idle directory view.
			results.set(
				oldNextKey,
				new ConvexError({
					message: "InvalidCursor: The saved directory Move view changed.",
					isConvexSystemError: true,
					paginationError: "InvalidCursor",
					reason: "saved_directory_view_changed",
				}),
			);
			results.set(watch_key(children, { ...cohortArgs, paginationOpts: { cursor: null } }), {
				page: afterFiles.slice(0, 50),
				isDone: false,
				continueCursor: "cohort-next",
				directoryView,
			});
			for (const callbacks of listeners.values()) for (const notify of [...callbacks]) notify();
		});
		expect(option_names(), "the picker keeps its displayed extent while rows move into the cohort stream").toEqual(
			files.map((file) => file.name),
		);
		await waitFor(() =>
			expect(listeners.get(refillKey)?.size, "the picker refills the stream that now holds its requested rows").toBe(1),
		);
		const nextPages = subscriptions.slice(subscriptionCount).flatMap(({ name, args: queryArgs }) => {
			const args = queryArgs as FunctionArgs<typeof app_convex_api.files_tree.list_tree_children>;
			return name === children && args.paginationOpts.cursor !== null ? [watch_key(children, args)] : [];
		});
		expect([...new Set(nextPages)], "only the blocking cohort stream asks for another picker page").toEqual([
			refillKey,
		]);
		act(() => {
			results.set(refillKey, { ...EMPTY_PAGE, page: afterFiles.slice(50), directoryView });
			listeners.get(refillKey)?.forEach((notify) => notify());
		});
		await waitFor(() =>
			expect(
				option_names(),
				"the matching refill shows every final picker name without losing the requested extent",
			).toEqual(afterFiles.map((file) => file.name)),
		);
	});

	test("Show more loads the next page of the folder", async () => {
		set_folder({
			parentId: "root",
			files: [tree_row({ id: "a.md", parentId: "root", kind: "file" })],
			nextFiles: [tree_row({ id: "b.md", parentId: "root", kind: "file" })],
		});
		set_shared_roots([]);
		render(<PickerHarness initialQuery="" />);

		await waitFor(() => expect(option_names()).toEqual(["a.md", "Show more"]));
		const textbox = screen.getByRole("textbox", { name: "Find a file" });
		fireEvent.keyDown(textbox, { key: "ArrowDown" });
		const showMoreId = textbox.getAttribute("aria-activedescendant");
		expect(showMoreId).toBe(screen.getByRole("option", { name: "Show more" }).id);
		fireEvent.keyDown(textbox, { key: "Enter" });
		await waitFor(() => expect(option_names()).toEqual(["a.md", "b.md"]));

		// The highlight stays on the second row, now b.md. Its new id makes a screen reader read it.
		await waitFor(() =>
			expect(textbox.getAttribute("aria-activedescendant")).toBe(screen.getByRole("option", { name: "b.md" }).id),
		);
		expect(textbox.getAttribute("aria-activedescendant"), "the highlighted row gets a new id").not.toBe(showMoreId);
	});
});

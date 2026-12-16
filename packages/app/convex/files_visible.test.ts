import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { FunctionReturnType } from "convex/server";
import type { Id } from "./_generated/dataModel.js";
import {
	test_convex,
	test_db_hold_move_slot,
	test_mocks,
	test_mocks_fill_db_with,
	test_run_with_flush,
} from "./setup.test.ts";
import type { ActionCtx, MutationCtx } from "./_generated/server.js";
import { files_pending_overlay_list } from "../server/files-pending-overlay.ts";
import { files_visible_db_create_reader } from "./files_visible_db.ts";
import type { files_visible_resolve_Store } from "../server/files-visible-resolve.ts";
import { access_control_db_ensure_role_assignment } from "./access_control.ts";
import type { files_PendingParent } from "../shared/files.ts";
import { files_sort_text_key } from "../shared/files-sort.ts";
import { files_metadata_QUERY_FIELDS_MAX } from "../shared/files-metadata.ts";
import { files_content_heads_db_wrap } from "../server/files-content-heads.ts";
import { insert_installation } from "./files_share_links.setup.test.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import { plugins_file_grants_db_ensure_pair } from "../server/plugins-file-grants.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function fixture(options: Parameters<typeof test_convex>[0] = {}) {
	const t = test_convex(options);
	const db = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx));
	const asUser = t.withIdentity({ issuer: "https://clerk.test", external_id: db.userId });
	return { t, db, asUser };
}

async function create_private(args: {
	f: Awaited<ReturnType<typeof fixture>>;
	path: string;
	kind?: "file" | "folder";
	threadId?: Id<"ai_chat_threads">;
	userId?: Id<"users">;
}) {
	const { f, kind = "folder", threadId, path, userId = f.db.userId } = args;

	const created = await f.t.mutation(internal.files_nodes.create_private_node_by_path, {
		organizationId: f.db.organizationId,
		workspaceId: f.db.workspaceId,
		userId,
		path,
		kind,
		...(threadId ? { threadId } : {}),
	});
	if (created._nay) throw new Error(created._nay.message);
	return created._yay;
}

async function create_saved(f: Awaited<ReturnType<typeof fixture>>, path: string) {
	const created = await f.asUser.mutation(api.files_nodes.create_folder_node, {
		membershipId: f.db.membershipId,
		parentId: "root",
		path,
	});
	if (created._nay) throw new Error(created._nay.message);
	return { kind: "saved" as const, id: created._yay.nodeId };
}

/**
 * A member of the fixture's workspace, with the workspace role `admin` and the organization role
 * `member`, like the admin of the tree access fixture in `files_nodes.setup.test.ts`.
 */
async function add_member(f: Awaited<ReturnType<typeof fixture>>) {
	const member = await f.t.run(async (ctx) => {
		const now = Date.now();
		const organization = await ctx.db.get("organizations", f.db.organizationId);
		if (!organization?.defaultWorkspaceId) throw new Error("Expected the organization default workspace");
		const userId = await ctx.db.insert("users", { clerkUserId: null });
		const membershipId = await ctx.db.insert("organizations_workspaces_users", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			userId,
			active: true,
			pendingOrganizationRemoval: false,
			updatedAt: now,
			displayName: "",
			sortDisplayName: "",
		});
		await access_control_db_ensure_role_assignment(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			userId,
			role: "admin",
			now,
		});
		await access_control_db_ensure_role_assignment(ctx, {
			organizationId: f.db.organizationId,
			workspaceId: organization.defaultWorkspaceId,
			userId,
			role: "member",
			now,
		});
		await ctx.db.insert("organizations_membership_lifetimes", {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			userId,
			membershipId,
			lifetime: 2,
			active: true,
		});
		return { userId, membershipId };
	});
	return { ...member, as: f.t.withIdentity({ issuer: "https://clerk.test", external_id: member.userId }) };
}

async function create_thread(f: Awaited<ReturnType<typeof fixture>>, clientGeneratedId: string) {
	const thread = await f.asUser.mutation(api.ai_chat.thread_create, {
		membershipId: f.db.membershipId,
		clientGeneratedId,
		title: clientGeneratedId,
		lastMessageAt: undefined,
	});
	if (thread._nay) throw new Error(thread._nay.message);
	return thread._yay.threadId;
}

async function move_draft(args: {
	f: Awaited<ReturnType<typeof fixture>>;
	userId: Id<"users">;
	target: { kind: "saved"; id: Id<"files_nodes"> };
	destParent: files_PendingParent;
	destName: string;
}) {
	const moved = await args.f.t.mutation(internal.files_pending_updates.upsert_file_pending_move_in_db, {
		organizationId: args.f.db.organizationId,
		workspaceId: args.f.db.workspaceId,
		userId: args.userId,
		target: args.target,
		destParent: args.destParent,
		destName: args.destName,
	});
	if (moved._nay) throw new Error(moved._nay.message);
}

/**
 * One page of an agent listing in path order. Each stream query runs on its own, like in the action.
 */
function list_agent(
	t: ReturnType<typeof test_convex>,
	args: Omit<Parameters<typeof files_pending_overlay_list>[1], "order">,
) {
	return files_pending_overlay_list({ runQuery: t.query } as unknown as Pick<ActionCtx, "runQuery">, {
		...args,
		order: "asc",
	});
}

describe("files_pending_overlay_list", () => {
	test("complete and ordinary lists return a locked child on a later page as a locked row", async () => {
		const owner = await fixture();
		const { t, db } = owner;
		const other = await t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "other" }));
		expect(
			await owner.asUser.mutation(api.organizations.invite_user_to_organization_workspace, {
				organizationId: db.organizationId,
				workspaceId: db.workspaceId,
				userIdToAdd: other.userId,
			}),
		).toEqual({ _yay: null });
		await create_saved(owner, "source/first");
		const hidden = await create_saved(owner, "source/secret-name");
		expect(
			await owner.asUser.mutation(api.files_sharing.restrict_node, {
				membershipId: db.membershipId,
				nodeId: hidden.id,
			}),
		).toEqual({ _yay: null });
		const args = {
			organizationId: db.organizationId,
			workspaceId: db.workspaceId,
			visibilityUserId: other.userId,
			subject: { kind: "user" as const, userId: other.userId, plugin: null },
			overlayUserId: other.userId,
			folderPath: "/source",
			mode: "children" as const,
			numItems: 1,
			cursor: null,
			requireComplete: true,
		};
		const first = await list_agent(t, args);
		if (first._nay) throw new Error(first._nay.message);
		expect(first._yay.items.map((item) => item.path)).toEqual(["/source/first"]);
		expect(first._yay.isDone).toBe(false);
		const second = await list_agent(t, { ...args, cursor: first._yay.continueCursor });
		// Only the saved fields show: no author.
		expect(second._yay?.items).toEqual([
			expect.objectContaining({ path: "/source/secret-name", kind: "folder", locked: true }),
		]);
		expect(second._yay?.items[0]).not.toHaveProperty("updatedBy");
		const ordinary = await list_agent(t, {
			...args,
			requireComplete: false,
			numItems: 10,
		});
		expect(ordinary._yay?.items.map((item) => [item.path, item.locked])).toEqual([
			["/source/first", false],
			["/source/secret-name", true],
		]);
		expect(ordinary._yay?.isDone).toBe(true);
		const readable = await list_agent(t, {
			...args,
			visibilityUserId: db.userId,
			subject: { kind: "user", userId: db.userId, plugin: null },
			overlayUserId: db.userId,
			numItems: 10,
		});
		expect(readable._yay?.items.map((item) => item.path)).toEqual(["/source/first", "/source/secret-name"]);
		expect(readable._yay?.isDone).toBe(true);
	});

	test("complete traversal keeps the owner's overlay and ignores another user's private drafts", async () => {
		const f = await fixture();
		const source = await create_saved(f, "source");
		const movedOut = await create_saved(f, "source/out");
		const removed = await create_saved(f, "source/removed");
		const movedIn = await create_saved(f, "outside");
		await create_private({ f, path: "/source/mine" });
		for (const [target, destParent, destName] of [
			[movedOut, { kind: "root" as const }, "out"],
			[movedIn, source, "in"],
		] as const) {
			expect(
				(
					await f.t.mutation(internal.files_pending_updates.upsert_file_pending_move_in_db, {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						userId: f.db.userId,
						target,
						destParent,
						destName,
					})
				)._nay,
			).toBeUndefined();
		}
		expect(
			(
				await f.t.mutation(internal.files_pending_updates.upsert_file_pending_archive_in_db, {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					userId: f.db.userId,
					target: removed,
				})
			)._nay,
		).toBeUndefined();
		const other = await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "other" }));
		expect(
			await f.asUser.mutation(api.organizations.invite_user_to_organization_workspace, {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				userIdToAdd: other.userId,
			}),
		).toEqual({ _yay: null });
		expect(
			(
				await f.t.mutation(internal.files_nodes.create_private_node_by_path, {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					userId: other.userId,
					path: "/source/foreign-private",
					kind: "folder",
				})
			)._nay,
		).toBeUndefined();
		const result = await list_agent(f.t, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			visibilityUserId: f.db.userId,
			subject: { kind: "user", userId: f.db.userId, plugin: null },
			overlayUserId: f.db.userId,
			folderPath: "/source",
			mode: "children",
			numItems: 10,
			cursor: null,
			requireComplete: true,
		});
		expect(result._yay?.items.map((item) => item.path)).toEqual(["/source/in", "/source/mine"]);
		expect(result._yay?.isDone).toBe(true);
		expect(JSON.stringify(result)).not.toContain("foreign-private");
	});

	test("lists the user's draft move to the root under its new name, but not one from another workspace", async () => {
		const f = await fixture();
		await create_saved(f, "source");
		const moved = await create_saved(f, "source/old-name");
		await move_draft({ f, userId: f.db.userId, target: moved, destParent: { kind: "root" }, destName: "new-name" });

		// The same user also owns the organization's default workspace. A root move there must stay there.
		const otherDb = await f.t.run(async (ctx) => {
			const organization = await ctx.db.get("organizations", f.db.organizationId);
			if (!organization?.defaultWorkspaceId) throw new Error("Expected the organization default workspace");
			const workspaceId = organization.defaultWorkspaceId;
			const membership = await ctx.db
				.query("organizations_workspaces_users")
				.withIndex("by_workspace_user_active", (q) => q.eq("workspaceId", workspaceId).eq("userId", f.db.userId))
				.first();
			if (!membership) throw new Error("Expected a membership in the default workspace");
			return { ...f.db, workspaceId, membershipId: membership._id };
		});
		const other = { ...f, db: otherDb };
		await create_saved(other, "elsewhere");
		const otherMoved = await create_saved(other, "elsewhere/other-old");
		await move_draft({
			f: other,
			userId: f.db.userId,
			target: otherMoved,
			destParent: { kind: "root" },
			destName: "other-new",
		});

		const result = await list_agent(f.t, {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			visibilityUserId: f.db.userId,
			subject: { kind: "user", userId: f.db.userId, plugin: null },
			overlayUserId: f.db.userId,
			folderPath: "/",
			mode: "children",
			numItems: 10,
			cursor: null,
		});
		expect(result._yay?.items.map((item) => item.path)).toEqual(["/new-name", "/source"]);
		expect(result._yay?.isDone).toBe(true);
	});

	test("rejects a cursor from a different folder", async () => {
		const f = await fixture();
		await create_private({ f, path: "/a/first" });
		await create_private({ f, path: "/b/second" });
		const scope = {
			organizationId: f.db.organizationId,
			workspaceId: f.db.workspaceId,
			visibilityUserId: f.db.userId,
			subject: { kind: "user" as const, userId: f.db.userId, plugin: null },
			overlayUserId: f.db.userId,
		};
		const first = await list_agent(f.t, {
			...scope,
			folderPath: "/",
			mode: "children",
			numItems: 1,
			cursor: null,
		});
		if (first._nay) throw new Error(first._nay.message);
		const other = await list_agent(f.t, {
			...scope,
			folderPath: "/a",
			mode: "children",
			numItems: 1,
			cursor: first._yay.continueCursor,
		});
		expect(other._nay?.message).toBe(
			"cursor does not match this listing; rerun the original command to get a fresh Next page cursor.",
		);
	});
});

describe("list_private_folder_children", () => {
	const REFUSED = { page: [], isDone: true, continueCursor: "" };

	function private_id(target: { kind: "private" | "saved"; id: string }) {
		if (target.kind !== "private") throw new Error("Expected a private target");
		return target.id as Id<"files_pending_nodes">;
	}

	async function list_pages(args: {
		as: Awaited<ReturnType<typeof fixture>>["asUser"];
		membershipId: Id<"organizations_workspaces_users">;
		folderId: Id<"files_pending_nodes">;
	}) {
		const pages: FunctionReturnType<typeof api.files_visible.list_private_folder_children>[] = [];
		let cursor: string | null = null;
		do {
			const page: FunctionReturnType<typeof api.files_visible.list_private_folder_children> = await args.as.query(
				api.files_visible.list_private_folder_children,
				{ membershipId: args.membershipId, folderId: args.folderId, paginationOpts: { numItems: 50, cursor } },
			);
			pages.push(page);
			cursor = page.isDone ? null : page.continueCursor;
		} while (cursor !== null && pages.length < 20);
		return pages;
	}

	test("pages drafts and moved-in saved nodes in name order, with folders mixed in", async () => {
		const f = await fixture();
		const box = private_id((await create_private({ f, path: "/box" })).target);
		const names: string[] = [];
		for (let index = 0; index < 120; index++) {
			const name = `item-${String(index).padStart(3, "0")}`;
			// Every third child is a folder, so folders and files mix in name order.
			await create_private({ f, path: `/box/${name}`, kind: index % 3 === 0 ? "folder" : "file" });
			names.push(name);
		}
		for (const [index, destName] of ["item-010b", "item-055b", "zz-moved"].entries()) {
			const saved = await create_saved(f, `source-${index}`);
			await move_draft({ f, userId: f.db.userId, target: saved, destParent: { kind: "private", id: box }, destName });
			names.push(destName);
		}

		const pages = await list_pages({ as: f.asUser, membershipId: f.db.membershipId, folderId: box });
		expect(pages.map((page) => page.page.length)).toEqual([50, 50, 23]);
		const rows = pages.flatMap((page) => page.page);
		expect(rows.map((row) => row.name)).toEqual(names.toSorted());
		expect(rows.find((row) => row.name === "item-003")).toMatchObject({ kind: "folder", preparing: false });
		// A text file created with no content yet is still preparing.
		expect(rows.find((row) => row.name === "item-004")).toMatchObject({ kind: "file", preparing: true });
		expect(rows.find((row) => row.name === "zz-moved")).toMatchObject({
			target: { kind: "saved" },
			kind: "folder",
			preparing: false,
		});
	});

	test("another user's folder and a discarded folder give an empty, done page", async () => {
		const f = await fixture();
		const kept = private_id((await create_private({ f, path: "/kept" })).target);
		await create_private({ f, path: "/kept/child.md", kind: "file" });
		const gone = await create_private({ f, path: "/gone" });
		if (!gone.pendingUpdateId) throw new Error("Expected the folder proposal");
		expect(
			(
				await f.asUser.mutation(api.files_pending_updates.discard_file_pending_update, {
					membershipId: f.db.membershipId,
					target: gone.target,
					pendingUpdateId: gone.pendingUpdateId,
					reviewedRevision: 1,
				})
			)._nay,
		).toBeUndefined();
		const member = await add_member(f);
		await create_private({ f, path: "/kept", userId: member.userId });

		const read = (as: typeof f.asUser, membershipId: typeof f.db.membershipId, folderId: Id<"files_pending_nodes">) =>
			as.query(api.files_visible.list_private_folder_children, {
				membershipId,
				folderId,
				paginationOpts: { numItems: 50, cursor: null },
			});
		expect(await read(member.as, member.membershipId, kept)).toEqual(REFUSED);
		expect(await read(f.asUser, f.db.membershipId, private_id(gone.target))).toEqual(REFUSED);
		// The owner still reads the kept folder, so the answers above are refusals, not an empty folder.
		expect((await read(f.asUser, f.db.membershipId, kept)).page.map((row) => row.name)).toEqual(["child.md"]);
	});

	test("leaves out a moved-in saved node once the user cannot read it", async () => {
		const f = await fixture();
		const member = await add_member(f);
		const folder = private_id((await create_private({ f, path: "/mine", userId: member.userId })).target);
		await create_private({ f, path: "/mine/draft", userId: member.userId });
		const saved = await create_saved(f, "plans");
		await move_draft({
			f,
			userId: member.userId,
			target: saved,
			destParent: { kind: "private", id: folder },
			destName: "moved",
		});

		const names = async () =>
			(await list_pages({ as: member.as, membershipId: member.membershipId, folderId: folder }))
				.flatMap((page) => page.page)
				.map((row) => row.name);
		expect(await names()).toEqual(["draft", "moved"]);

		expect(
			await f.asUser.mutation(api.files_sharing.restrict_node, { membershipId: f.db.membershipId, nodeId: saved.id }),
		).toEqual({ _yay: null });
		expect(await names()).toEqual(["draft"]);
	});

	test("leaves out a draft child once the user cannot read its saved ancestor", async () => {
		const f = await fixture();
		const member = await add_member(f);
		const plans = await create_saved(f, "plans");
		const box = private_id((await create_private({ f, path: "/plans/box", userId: member.userId })).target);
		await create_private({ f, path: "/plans/box/note.md", kind: "file", userId: member.userId });

		const names = async () =>
			(await list_pages({ as: member.as, membershipId: member.membershipId, folderId: box }))
				.flatMap((page) => page.page)
				.map((row) => row.name);
		expect(await names()).toEqual(["note.md"]);

		expect(
			await f.asUser.mutation(api.files_sharing.restrict_node, { membershipId: f.db.membershipId, nodeId: plans.id }),
		).toEqual({ _yay: null });
		expect(await names()).toEqual([]);
	});

	test("leaves out a moved-in saved node that is archived before the overlay jobs run", async () => {
		const f = await fixture();
		const box = private_id((await create_private({ f, path: "/box" })).target);
		const saved = await create_saved(f, "plans");
		await move_draft({
			f,
			userId: f.db.userId,
			target: saved,
			destParent: { kind: "private", id: box },
			destName: "moved",
		});
		const names = async () =>
			(await list_pages({ as: f.asUser, membershipId: f.db.membershipId, folderId: box }))
				.flatMap((page) => page.page)
				.map((row) => row.name);
		expect(await names()).toEqual(["moved"]);

		// A raw write skips the flush, so the place still says visible, like the window before the jobs run.
		await f.t.run((ctx) => ctx.db.patch("files_nodes", saved.id, { archiveOperationId: "archive-1" }));
		expect(await names()).toEqual([]);
	});

	// Guard = floor(3,000 index ranges / index ranges read by the worst row). The worst row is a saved
	// node moved into the folder that is its own restricted scope, so each row runs a fresh access
	// check. The member reads it through their second role, so the check reads the roles.
	test("the page guard fits the measured reads of the worst row", async () => {
		const f = await fixture();
		const member = await add_member(f);
		const folder = private_id((await create_private({ f, path: "/mine", userId: member.userId })).target);
		for (let index = 0; index < 6; index++) {
			const saved = await create_saved(f, `restricted-${index}`);
			expect(
				await f.asUser.mutation(api.files_sharing.restrict_node, { membershipId: f.db.membershipId, nodeId: saved.id }),
			).toEqual({ _yay: null });
			await f.t.run(async (ctx) => {
				const now = Date.now();
				// The member's draft move needs write access too.
				for (const [principal, permission] of [
					[{ principalKind: "role" as const, role: "member" as const }, "content.read"],
					[{ principalKind: "role" as const, role: "member" as const }, "content.write"],
				] as const) {
					await ctx.db.insert("access_control_permission_grants", {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						resourceKind: "file",
						resourceId: String(saved.id),
						...principal,
						permission,
						createdAt: now,
						updatedAt: now,
					});
				}
			});
			await move_draft({
				f,
				userId: member.userId,
				target: saved,
				destParent: { kind: "private", id: folder },
				destName: `a-${index}`,
			});
		}

		const read_cost = (numItems: number) =>
			member.as.run(async (ctx) => {
				const before = await ctx.meta.getTransactionMetrics();
				const result = await ctx.runQuery(api.files_visible.list_private_folder_children, {
					membershipId: member.membershipId,
					folderId: folder,
					paginationOpts: { numItems, cursor: null },
				});
				const after = await ctx.meta.getTransactionMetrics();
				return { rows: result.page.length, ranges: after.databaseQueries.used - before.databaseQueries.used };
			});

		// The page cost minus the cost of a one-row page is what the other rows read.
		const one = await read_cost(1);
		const six = await read_cost(6);
		expect([one.rows, six.rows]).toEqual([1, 6]);
		const perRow = (six.ranges - one.ranges) / 5;
		expect(perRow).toBeGreaterThan(0);
		expect(250).toBeLessThanOrEqual(Math.floor(3000 / perRow));
	});

	// convex-test gives a split cursor to a page that reads more than `numItems` + 1 rows. A page pinned
	// by an end cursor reads every row up to that cursor, like a reactive rerun after many creates.
	test("a page whose end cursor holds more than 250 rows asks for a split", async () => {
		const f = await fixture();
		const box = private_id((await create_private({ f, path: "/box" })).target);
		for (let index = 0; index < 260; index++) {
			await create_private({ f, path: `/box/n-${String(index).padStart(3, "0")}.md`, kind: "file" });
		}
		const read = (paginationOpts: { numItems: number; cursor: string | null; endCursor?: string }) =>
			f.asUser.query(api.files_visible.list_private_folder_children, {
				membershipId: f.db.membershipId,
				folderId: box,
				paginationOpts,
			});

		const first = await read({ numItems: 200, cursor: null });
		const endCursor = (await read({ numItems: 55, cursor: first.continueCursor })).continueCursor;
		expect(await read({ numItems: 200, cursor: null, endCursor })).toEqual({
			page: [],
			isDone: false,
			continueCursor: endCursor,
			splitCursor: expect.any(String),
			pageStatus: "SplitRequired",
		});
		// A pinned page under the guard gives its rows.
		expect((await read({ numItems: 250, cursor: null, endCursor: first.continueCursor })).page).toHaveLength(200);
	});
});

describe("has_drafts_in_folder", () => {
	test("says whether the caller's drafts add, move or remove items in a saved folder", async () => {
		const f = await fixture();
		const has_drafts = (folderId: Id<"files_nodes"> | "root", as = f.asUser, membershipId = f.db.membershipId) =>
			as.query(api.files_tree.has_drafts_in_folder, { membershipId, folderId });
		const archive_draft = async (target: { kind: "saved"; id: Id<"files_nodes"> }) => {
			const archived = await f.t.mutation(internal.files_pending_updates.upsert_file_pending_archive_in_db, {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				userId: f.db.userId,
				target,
			});
			if (archived._nay) throw new Error(archived._nay.message);
		};

		const created = await create_saved(f, "created");
		await create_private({ f, path: "/created/draft.md", kind: "file" });
		const movedIn = await create_saved(f, "moved-in");
		await move_draft({
			f,
			userId: f.db.userId,
			target: await create_saved(f, "source/outside"),
			destParent: movedIn,
			destName: "in",
		});
		const movedOut = await create_saved(f, "moved-out");
		await move_draft({
			f,
			userId: f.db.userId,
			target: await create_saved(f, "moved-out/child"),
			destParent: created,
			destName: "child",
		});
		const deleted = await create_saved(f, "deleted");
		await archive_draft(await create_saved(f, "deleted/child"));

		// A draft with no move and no delete, like a draft that only changes content, makes no place and
		// no hide. The real content flow needs R2, so the draft is written directly and the flush runs on it.
		const edited = await create_saved(f, "edited");
		const editedChild = await create_saved(f, "edited/child");
		await test_run_with_flush(f.t, async (ctx) => {
			const now = Date.now();
			await ctx.db.insert("files_pending_updates", {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				userId: f.db.userId,
				target: editedChild,
				revision: 1,
				size: 0,
				updatedAt: now,
				expiresAt: now + 4 * 60 * 60 * 1000,
			});
		});

		const empty = await create_saved(f, "empty");
		for (const [folder, expected] of [
			[created.id, true],
			[movedIn.id, true],
			[movedOut.id, true],
			[deleted.id, true],
			[edited.id, false],
			[empty.id, false],
			["root", false],
		] as const) {
			expect([folder, await has_drafts(folder)]).toEqual([folder, expected]);
		}

		// The root works like any folder.
		await create_private({ f, path: "/root-draft.md", kind: "file" });
		expect(await has_drafts("root")).toBe(true);

		// A member who cannot read the folder gets false, even with a draft there.
		const member = await add_member(f);
		await create_private({ f, path: "/created/member-draft.md", kind: "file", userId: member.userId });
		expect(await has_drafts(created.id, member.as, member.membershipId)).toBe(true);
		expect(
			await f.asUser.mutation(api.files_sharing.restrict_node, { membershipId: f.db.membershipId, nodeId: created.id }),
		).toEqual({ _yay: null });
		expect(await has_drafts(created.id, member.as, member.membershipId)).toBe(false);
	});
});

describe("files_visible_db_create_reader", () => {
	test.each([
		{ path: "/open/direct.txt", parents: [] },
		{ path: "/open/middle/leaf.txt", parents: ["/open/middle"] },
	])("resumes $path with progress only for completed parent folders", async ({ path, parents }) => {
		const f = await fixture();
		const root = await create_saved(f, "open");
		for (const parent of parents) await create_saved(f, parent.slice(1));
		const created = await create_private({ f, path, kind: "file" });
		const docs = new Map<string, string>();
		const progressWrites: string[] = [];
		const progressDeletes: string[] = [];
		const store: files_visible_resolve_Store = {
			get: async (key) => docs.get(key) ?? null,
			set: async (key, value) => {
				if (key.startsWith("traversal:") && key.includes(":progress:")) progressWrites.push(JSON.parse(value).path);
				docs.set(key, value);
			},
			delete: async (key) => {
				if (key.startsWith("traversal:") && key.includes(":progress:")) progressDeletes.push(key);
				docs.delete(key);
			},
		};
		let finished = false;
		let slices = 0;
		for (; slices < 200; slices++) {
			const result = await f.t.run(async (ctx) => {
				const reader = await files_visible_db_create_reader(ctx, {
					...f.db,
					resume: { store, fence: "same-view" },
				});
				return await reader.resumeTraversal(
					{ root, rootPath: "/open", target: created.target, path },
					{ stepLimit: 1 },
				);
			});
			if (result.status === "unfinished") continue;
			expect(result.status).toBe("resolved");
			if (result.status === "resolved") expect(result.value.entry.path).toBe(path);
			finished = true;
			break;
		}
		expect(finished).toBe(true);
		expect(slices).toBeGreaterThan(1);
		expect(progressWrites, "Only completed intermediate folders need progress").toEqual(parents);
		expect(progressDeletes).toHaveLength(parents.length ? 1 : 0);
		expect([...docs.keys()].filter((key) => key.startsWith("traversal:") && key.includes(":progress:"))).toEqual([]);
	});

	test("resolves preparing files by owner path without exposing a saved placeholder", async () => {
		const f = await fixture();
		const created = await create_private({ f, path: "/draft/new.txt", kind: "file" });
		const read = await f.t.run(async (ctx) => {
			const reader = await files_visible_db_create_reader(ctx, f.db);
			return {
				byTarget: await reader.resolveTarget(created.target),
				byPath: await reader.resolvePath("/draft/new.txt"),
				exhausted: reader.exhausted,
			};
		});
		expect(read.byTarget).toEqual(read.byPath);
		expect(read.byTarget).toMatchObject({ kind: "private", path: "/draft/new.txt" });
		expect(read.exhausted).toBe(false);
		expect(await f.t.run((ctx) => ctx.db.query("files_nodes").collect())).toEqual([]);
	});

	test("hides a private target from another owner and from an inactive member", async () => {
		const f = await fixture();
		const created = await create_private({ f, path: "/draft" });
		const other = await f.t.run((ctx) => test_mocks_fill_db_with.membership(ctx, { organizationName: "other" }));
		expect(
			await f.t.run(async (ctx) =>
				(await files_visible_db_create_reader(ctx, { ...f.db, userId: other.userId })).resolveTarget(created.target),
			),
		).toBeNull();
		await f.t.run((ctx) => ctx.db.patch("organizations_workspaces_users", f.db.membershipId, { active: false }));
		expect(
			await f.t.run(async (ctx) => (await files_visible_db_create_reader(ctx, f.db)).resolveTarget(created.target)),
		).toBeNull();
	});
});

describe("list_files_pending_updates", () => {
	function list(
		f: Awaited<ReturnType<typeof fixture>>,
		listKey: string,
		paginationOpts: { numItems: number; cursor: string | null; endCursor?: string },
	) {
		return f.asUser.query(api.files_pending_list.list_files_pending_updates, {
			membershipId: f.db.membershipId,
			listKey,
			paginationOpts,
		});
	}

	// Each row's path comes from its own view query, like the Pending tab loads it.
	async function list_paths(f: Awaited<ReturnType<typeof fixture>>, listKey: string) {
		const paths: string[] = [];
		let cursor: string | null = null;
		do {
			const page: FunctionReturnType<typeof api.files_pending_list.list_files_pending_updates> = await list(
				f,
				listKey,
				{ numItems: 20, cursor },
			);
			for (const row of page.page) {
				const view = await f.asUser.query(api.files_pending_target.get_file_pending_target, {
					membershipId: f.db.membershipId,
					target: row.target,
				});
				paths.push(view?.entry.path ?? "restricted");
			}
			cursor = page.isDone ? null : page.continueCursor;
		} while (cursor !== null);
		return paths;
	}

	function summary(f: Awaited<ReturnType<typeof fixture>>, listKey?: string) {
		return f.asUser.query(api.files_pending_list.get_files_pending_updates_summary, {
			membershipId: f.db.membershipId,
			...(listKey ? { listKey } : {}),
		});
	}

	// Copies of one proposal's "all" list row. The list and the summary read only these rows first.
	async function add_list_rows(f: Awaited<ReturnType<typeof fixture>>, count: number) {
		await f.t.run(async (ctx) => {
			const row = await ctx.db
				.query("files_pending_list_rows")
				.withIndex("by_user", (q) => q.eq("userId", f.db.userId))
				.filter((q) => q.eq(q.field("listKey"), "all"))
				.first();
			if (!row) throw new Error("Expected a list row");
			const { _id, _creationTime, ...fields } = row;
			for (let index = 0; index < count; index++) {
				await ctx.db.insert("files_pending_list_rows", { ...fields, updatedAt: index });
			}
		});
	}

	test("lists the newest change first, at most 5 rows per page", async () => {
		const f = await fixture();
		for (let index = 0; index < 7; index++) {
			await create_private({ f, path: `/review-${index}.md`, kind: "file" });
			vi.advanceTimersByTime(1000);
		}

		const first = await list(f, "all", { numItems: 20, cursor: null });
		expect(first.page).toHaveLength(5);
		expect(first.isDone).toBe(false);
		expect(await list_paths(f, "all")).toEqual([6, 5, 4, 3, 2, 1, 0].map((index) => `/review-${index}.md`));
	});

	test("lists one source by list key, and a bad key gives an empty done page", async () => {
		const f = await fixture();
		const chat = await create_thread(f, "pending-chat");
		await create_private({ f, path: "/own.md", kind: "file" });
		vi.advanceTimersByTime(1000);
		await create_private({ f, path: "/chat.md", kind: "file", threadId: chat });

		expect(await list_paths(f, "all")).toEqual(["/chat.md", "/own.md"]);
		expect(await list_paths(f, "own")).toEqual(["/own.md"]);
		expect(await list_paths(f, chat)).toEqual(["/chat.md"]);
		expect(await list(f, "not-a-key", { numItems: 5, cursor: null })).toEqual({
			page: [],
			isDone: true,
			continueCursor: "",
		});
		expect(await summary(f)).toEqual({ count: 2, truncated: false });
		expect(await summary(f, "own")).toEqual({ count: 1, truncated: false });
		expect(await summary(f, chat)).toEqual({ count: 1, truncated: false });
		expect(await summary(f, "optimistic-thread")).toEqual({ count: 0, truncated: false });
	});

	test("skips a folder draft that holds a draft before paging and in the count", async () => {
		const f = await fixture();
		await create_private({ f, path: "/qa/page.md", kind: "file" });
		await create_private({ f, path: "/a/b" });

		// One row per page. Every page that is not the last one must hold a row, so a hidden
		// folder never uses a slot.
		let cursor: string | null = null;
		do {
			const page: FunctionReturnType<typeof api.files_pending_list.list_files_pending_updates> = await list(f, "all", {
				numItems: 1,
				cursor,
			});
			if (!page.isDone) expect(page.page).toHaveLength(1);
			cursor = page.isDone ? null : page.continueCursor;
		} while (cursor !== null);
		expect((await list_paths(f, "all")).toSorted()).toEqual(["/a/b", "/qa/page.md"]);
		expect(await summary(f)).toEqual({ count: 2, truncated: false });

		// Discarding the only file inside brings the empty folder back as its own change.
		const rows = (await list(f, "all", { numItems: 5, cursor: null })).page;
		const paths = await list_paths(f, "all");
		const file = rows[paths.indexOf("/qa/page.md")];
		if (!file) throw new Error("Expected the file draft");
		expect(
			(
				await f.asUser.mutation(api.files_pending_updates.discard_file_pending_update, {
					membershipId: f.db.membershipId,
					target: file.target,
					pendingUpdateId: file.pendingUpdateId,
					reviewedRevision: file.revision,
				})
			)._nay,
		).toBeUndefined();
		expect((await list_paths(f, "all")).toSorted()).toEqual(["/a/b", "/qa"]);
		expect(await summary(f)).toEqual({ count: 2, truncated: false });
	});

	test("hides a folder from one chat that holds a draft from another chat in every count", async () => {
		const f = await fixture();
		const chatA = await create_thread(f, "pending-chat-a");
		const chatB = await create_thread(f, "pending-chat-b");
		await create_private({ f, path: "/reports", kind: "folder", threadId: chatA });
		await create_private({ f, path: "/reports/june.md", kind: "file", threadId: chatB });

		expect(await summary(f, chatA)).toEqual({ count: 0, truncated: false });
		expect(await summary(f, chatB)).toEqual({ count: 1, truncated: false });
		expect(await summary(f)).toEqual({ count: 1, truncated: false });

		// The list skips the folder, so the draft's view names it as a parent to save with it.
		const [row] = (await list(f, chatB, { numItems: 5, cursor: null })).page;
		expect(
			await f.asUser.query(api.files_pending_target.get_file_pending_target, {
				membershipId: f.db.membershipId,
				target: row!.target,
			}),
		).toMatchObject({ entry: { path: "/reports/june.md" }, requiredParents: [{ path: "/reports" }] });
	});

	test("counts up to 500 changes and says 500+ past that", async () => {
		const f = await fixture();
		await create_private({ f, path: "/one.md", kind: "file" });
		await add_list_rows(f, 499);
		expect(await summary(f)).toEqual({ count: 500, truncated: false });
		await add_list_rows(f, 1);
		expect(await summary(f)).toEqual({ count: 500, truncated: true });
	});

	// One page reads its list rows and each row's stored proposal only. A row's path and access load
	// in its own `get_file_pending_target` query, so a deep draft costs a page no more than a shallow
	// one. This is the "1 range per row" in the guard of `list_files_pending_updates`.
	test("a page costs 1 range more per row, at any draft depth", async () => {
		const f = await fixture();
		const cost = () =>
			f.asUser.run(async (ctx) => {
				const before = await ctx.meta.getTransactionMetrics();
				await ctx.runQuery(api.files_pending_list.list_files_pending_updates, {
					membershipId: f.db.membershipId,
					listKey: "all",
					paginationOpts: { numItems: 5, cursor: null },
				});
				const after = await ctx.meta.getTransactionMetrics();
				return after.databaseQueries.used - before.databaseQueries.used;
			});

		await create_private({ f, path: "/shallow.md", kind: "file" });
		const one = await cost();
		await create_private({ f, path: `/${Array.from({ length: 30 }, () => "d").join("/")}/deep.md`, kind: "file" });
		const two = await cost();
		await create_private({ f, path: "/other.md", kind: "file" });
		const three = await cost();
		expect([two - one, three - two]).toEqual([1, 1]);
	});

	// convex-test gives a split cursor to a page that reads more than `numItems` + 1 rows. A page pinned
	// by an end cursor reads every row up to that cursor, like a reactive rerun after many changes.
	test("a page whose end cursor holds more than 3,000 rows asks for a split", async () => {
		const f = await fixture();
		await create_private({ f, path: "/one.md", kind: "file" });
		await add_list_rows(f, 3001);
		// The same index and order as the list query, so its cursors fit the list query.
		const end_cursor = (numItems: number) =>
			f.t.run(
				async (ctx) =>
					(
						await ctx.db
							.query("files_pending_list_rows")
							.withIndex("by_org_ws_user_listKey_updatedAt", (q) =>
								q
									.eq("organizationId", f.db.organizationId)
									.eq("workspaceId", f.db.workspaceId)
									.eq("userId", f.db.userId)
									.eq("moveView.cohortId", undefined)
									.eq("moveView.view", undefined)
									.eq("listKey", "all"),
							)
							.order("desc")
							.paginate({ numItems, cursor: null })
					).continueCursor,
			);

		const endCursor = await end_cursor(3001);
		expect(await list(f, "all", { numItems: 5, cursor: null, endCursor })).toEqual({
			page: [],
			isDone: false,
			continueCursor: endCursor,
			splitCursor: expect.any(String),
			pageStatus: "SplitRequired",
		});
		// A pinned page under the guard gives its rows.
		expect((await list(f, "all", { numItems: 5, cursor: null, endCursor: await end_cursor(5) })).page).toHaveLength(5);
	});

	test("keeps a page's end at the given endCursor", async () => {
		// The convex/react hook sends `endCursor` when it splits a page, to keep the page's end fixed.
		const f = await fixture();
		await create_private({ f, path: "/one.md", kind: "file" });
		await create_private({ f, path: "/two.md", kind: "file" });
		await create_private({ f, path: "/three.md", kind: "file" });

		const first = await list(f, "all", { numItems: 1, cursor: null });
		const second = await list(f, "all", { numItems: 1, cursor: first.continueCursor });

		// An end cursor wins over `numItems`, so the page holds both rows.
		const pinned = await list(f, "all", { numItems: 1, cursor: null, endCursor: second.continueCursor });
		expect(pinned.page).toHaveLength(2);
		expect(pinned.continueCursor).toBe(second.continueCursor);
		expect(pinned.isDone).toBe(false);
	});
});

describe("list_files_pending_sources", () => {
	test("pages the sources newest first, 20 at a time, without All changes", async () => {
		const f = await fixture();
		await create_private({ f, path: "/own.md", kind: "file" });
		const threadIds: Id<"ai_chat_threads">[] = [];
		for (let index = 0; index < 21; index++) {
			// Thread writes allow 12 per minute.
			vi.advanceTimersByTime(10_000);
			const threadId = await create_thread(f, `pending-source-${index}`);
			threadIds.push(threadId);
			await create_private({ f, path: `/chat-${index}.md`, kind: "file", threadId });
		}

		const read = (cursor: string | null) =>
			f.asUser.query(api.files_pending_list.list_files_pending_sources, {
				membershipId: f.db.membershipId,
				paginationOpts: { numItems: 20, cursor },
			});
		const first = await read(null);
		expect(first.isDone).toBe(false);
		const second = await read(first.continueCursor);
		expect(second.isDone).toBe(true);
		expect([...first.page, ...second.page].map((row) => row.listKey)).toEqual([...threadIds.toReversed(), "own"]);
	});
});

describe("get_pending_move_occupant", () => {
	function occupant(args: {
		f: Awaited<ReturnType<typeof fixture>>;
		as?: Awaited<ReturnType<typeof fixture>>["asUser"];
		membershipId?: Id<"organizations_workspaces_users">;
		path: string;
		nodeId?: string;
	}) {
		const { f, as = f.asUser, membershipId = f.db.membershipId, path, nodeId = "moving-node" } = args;
		return as.query(api.files_pending_updates.get_pending_move_occupant, { membershipId, nodeId, path });
	}

	test("returns a readable occupant, and not a hidden one or the moving node itself", async () => {
		const f = await fixture();
		const member = await add_member(f);
		const taken = await create_saved(f, "taken");
		const asMember = { f, as: member.as, membershipId: member.membershipId, path: "/taken" };

		expect(await occupant(asMember)).toEqual({ nodeId: taken.id, hasActiveChild: false });
		expect(await occupant({ f, path: "/taken", nodeId: taken.id })).toBeNull();
		expect(
			await f.asUser.mutation(api.files_sharing.restrict_node, { membershipId: f.db.membershipId, nodeId: taken.id }),
		).toEqual({ _yay: null });
		expect(await occupant(asMember)).toBeNull();
		expect(await occupant({ f, path: "/taken" })).toEqual({ nodeId: taken.id, hasActiveChild: false });
	});

	test("counts a folder whose only child is a restricted root as empty", async () => {
		const f = await fixture();
		const box = await create_saved(f, "box");
		const secret = await create_saved(f, "box/secret");
		expect(
			await f.asUser.mutation(api.files_sharing.restrict_node, { membershipId: f.db.membershipId, nodeId: secret.id }),
		).toEqual({ _yay: null });
		// The restricted child may be hidden from the caller, so it never counts.
		expect(await occupant({ f, path: "/box" })).toEqual({ nodeId: box.id, hasActiveChild: false });

		await create_saved(f, "box/open");
		expect(await occupant({ f, path: "/box" })).toEqual({ nodeId: box.id, hasActiveChild: true });
	});
});

describe("internal_list_children_places", () => {
	test("a folders-only page reads the user's draft folders and no draft file", async () => {
		// The draft files sort before the draft folders, and there are more of them than one page holds.
		const page = async (fileCount: number) => {
			const f = await fixture();
			await create_saved(f, "source");
			for (let index = 0; index < fileCount; index++)
				await create_private({ f, path: `/source/a-${index}.md`, kind: "file" });
			await create_private({ f, path: "/source/z-one" });
			await create_private({ f, path: "/source/z-two" });

			return await f.t.run(async (ctx) => {
				const before = await ctx.meta.getTransactionMetrics();
				const result = await ctx.runQuery(internal.files_visible.internal_list_children_places, {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					visibilityUserId: f.db.userId,
					subject: { kind: "user", userId: f.db.userId, plugin: null },
					overlayUserId: f.db.userId,
					folderPath: "/source",
					kind: "folder",
					orderBy: "name",
					order: "asc",
					numItems: 2,
					position: { rangeStart: null, cursor: null, lastKey: null },
				});
				const after = await ctx.meta.getTransactionMetrics();
				if (result._nay) throw new Error(result._nay.message);
				return {
					names: result._yay.rows.map((row) => row.item?.name),
					documents: after.documentsRead.used - before.documentsRead.used,
				};
			});
		};

		const none = await page(0);
		const many = await page(50);

		expect(none.names).toEqual(["z-one", "z-two"]);
		expect(many.names).toEqual(["z-one", "z-two"]);
		expect(many.documents, "50 draft files cost no read").toBe(none.documents);
	});

	test("a draft extension page reads the same number of documents with 120 other drafts", async () => {
		const f = await fixture();
		await create_saved(f, "source");
		await create_private({ f, path: "/source/z-one.md", kind: "file" });
		await create_private({ f, path: "/source/z-two.md", kind: "file" });
		const page = () =>
			f.t.run(async (ctx) => {
				const before = await ctx.meta.getTransactionMetrics();
				const result = await ctx.runQuery(internal.files_visible.internal_list_children_places, {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					visibilityUserId: f.db.userId,
					subject: { kind: "user", userId: f.db.userId, plugin: null },
					overlayUserId: f.db.userId,
					folderPath: "/source",
					kind: "file",
					lowercaseExtension: "md",
					orderBy: "name",
					order: "asc",
					numItems: 100,
					position: { rangeStart: null, cursor: null, lastKey: null },
				});
				const after = await ctx.meta.getTransactionMetrics();
				if (result._nay) throw new Error(result._nay.message);
				return {
					names: result._yay.rows.map((row) => row.item?.name),
					documents: after.documentsRead.used - before.documentsRead.used,
				};
			});

		const baseline = await page();
		for (let index = 0; index < 120; index++) await create_private({ f, path: `/source/a-${index}.txt`, kind: "file" });
		const crowded = await page();

		expect(crowded.documents, "120 unrelated draft files cost no reads").toBe(baseline.documents);
		expect(crowded.names).toEqual(["z-one.md", "z-two.md"]);
	});
});

describe("internal_list_children_saved", () => {
	test("a service account stream stops at the read budget and goes on from its position", async () => {
		const f = await fixture();
		const created = await f.asUser.mutation(api.access_control.create_service_account, {
			membershipId: f.db.membershipId,
			name: "Lister",
		});
		if (created._nay) throw new Error(created._nay.message);
		const { serviceAccountId } = created._yay;
		const big = await create_saved(f, "big");
		const grant = await f.asUser.mutation(api.access_control.set_service_account_grant, {
			membershipId: f.db.membershipId,
			serviceAccountId,
			resource: { kind: "file", nodeId: big.id },
			level: "read",
		});
		if (grant._nay) throw new Error(grant._nay.message);
		const names = Array.from({ length: 1_100 }, (_, index) => `f-${String(index).padStart(4, "0")}.md`);
		await test_run_with_flush(f.t, async (ctx) => {
			for (const name of names) {
				const nodeId = await ctx.db.insert("files_nodes", {
					...test_mocks.files.base(),
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					createdBy: f.db.userId,
					updatedBy: f.db.userId,
					parentId: big.id,
					name,
					sortName: files_sort_text_key(name),
					kind: "file",
					path: `/big/${name}`,
					treePath: `/big/${name}`,
					pathDepth: 2,
					lowercaseExtension: "md",
					parentExtendedScopeNodeId: big.id,
				});
				// Each file is its own extended root inside /big, so each row checks its own grants first.
				await ctx.db.patch("files_nodes", nodeId, { extendedScopeNodeId: nodeId });
			}
			// With a role, each of those checks also reads the role's grant.
			await ctx.db.patch("access_control_service_accounts", serviceAccountId, { role: "member" });
		});

		// Outside the owner's overlay every extended root row costs its own access check,
		// so 1,050 rows do not fit the 3,000 range budget of one call. The rest of that page is read
		// again and skipped up to `lastKey`.
		let position: { rangeStart: string | null; cursor: string | null; lastKey: unknown[] | null } = {
			rangeStart: null,
			cursor: null,
			lastKey: null,
		};
		const decided: number[] = [];
		const seen: string[] = [];
		for (let call = 0; call < 10; call++) {
			const result = await f.t.query(internal.files_visible.internal_list_children_saved, {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				visibilityUserId: f.db.userId,
				subject: { kind: "service_account", serviceAccountId },
				folderPath: "/big",
				orderBy: "name",
				order: "asc",
				numItems: 1_050,
				position,
			});
			if (result._nay) throw new Error(result._nay.message);
			decided.push(result._yay.decided);
			seen.push(...result._yay.rows.map((row) => row.item!.name));
			position = result._yay.position;
			if (result._yay.done) break;
		}
		expect(decided[0]).toBeLessThan(1_050);
		expect(seen).toEqual(names);
	});

	// The read budget check runs before each row and stops a call past 3,000 ranges, so the 1,096
	// ranges left under Convex's 4,096 must hold one more row. The worst row is a restricted child
	// with no cached answer: it reads the member's grants and both roles on its own scope (9 ranges
	// measured, so a call stops near 3,004).
	// A guest (no workspace role) opens /big only through a grant on it. Their rows must fit the limits too.
	test.each(["member", "guest"] as const)(
		"ls of a folder with many restricted children stays under the Convex limits (%s)",
		async (caller) => {
			const f = await fixture();
			const member = await add_member(f);
			const big = await create_saved(f, "big");
			if (caller === "guest")
				await f.t.run(async (ctx) => {
					for (const assignment of await ctx.db.query("access_control_role_assignments").collect())
						if (assignment.userId === member.userId)
							await ctx.db.delete("access_control_role_assignments", assignment._id);
					await ctx.db.patch("files_nodes", big.id, { restrictedScopeNodeId: big.id, isRestrictedScopeRoot: true });
					await ctx.db.insert("access_control_permission_grants", {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						resourceKind: "file",
						resourceId: String(big.id),
						principalKind: "user",
						userId: member.userId,
						permission: "content.read",
						createdAt: Date.now(),
						updatedAt: Date.now(),
					});
				});
			const names = Array.from({ length: 600 }, (_, index) => `r-${String(index).padStart(3, "0")}`);
			await f.t.run(async (ctx) => {
				for (const name of names) {
					const nodeId = await ctx.db.insert("files_nodes", {
						...test_mocks.files.base(),
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						createdBy: f.db.userId,
						updatedBy: f.db.userId,
						parentId: big.id,
						name,
						sortName: files_sort_text_key(name),
						kind: "folder",
						path: `/big/${name}`,
						treePath: `/big/${name}/`,
						pathDepth: 2,
						isRestrictedScopeRoot: true,
					});
					// Each child is its own restricted root, so no access answer is shared between rows.
					await ctx.db.patch("files_nodes", nodeId, { restrictedScopeNodeId: nodeId });
				}
			});
			const list = (
				numItems: number,
				position: { rangeStart: string | null; cursor: string | null; lastKey: unknown[] | null },
			) =>
				member.as.run(async (ctx) => {
					const before = await ctx.meta.getTransactionMetrics();
					const result = await ctx.runQuery(internal.files_visible.internal_list_children_saved, {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						visibilityUserId: member.userId,
						subject: { kind: "user", userId: member.userId, plugin: null },
						overlayUserId: member.userId,
						folderPath: "/big",
						orderBy: "name",
						order: "asc",
						numItems,
						position,
					});
					const after = await ctx.meta.getTransactionMetrics();
					if (result._nay) throw new Error(result._nay.message);
					return { ...result._yay, ranges: after.databaseQueries.used - before.databaseQueries.used };
				});
			const start = { rangeStart: null, cursor: null, lastKey: null };

			// The page cost minus the cost of a one-row page is what the other rows read.
			const one = await list(1, start);
			const eleven = await list(11, start);
			const perRow = (eleven.ranges - one.ranges) / 10;
			expect(perRow).toBeGreaterThan(0);
			expect(3_000 + perRow).toBeLessThan(4_096);

			// Every row comes back locked, over calls that each stay under the limit.
			let position: { rangeStart: string | null; cursor: string | null; lastKey: unknown[] | null } = start;
			const seen: string[] = [];
			const ranges: number[] = [];
			for (let call = 0; call < 10; call++) {
				const result = await list(1_000, position);
				ranges.push(result.ranges);
				for (const row of result.rows) {
					expect(row.item).toMatchObject({ locked: true });
					seen.push(row.item!.name);
				}
				position = result.position;
				if (result.done) break;
			}
			expect(seen).toEqual(names);
			expect(Math.max(...ranges)).toBeLessThan(4_096);
		},
	);
});

/**
 * Under a restricted `/t`, the member is added to `/t/m` only. Under it, one Add-people chain per
 * item in `chains`, `depth` folders deep, with the member added again only at its top. Each deepest
 * folder holds `hits` files the member cannot open. The search starts at `/t/m`, since a walk
 * from `/` stops at the locked `/t`.
 *
 * `principal` says who gets the member's grants: the member, the member's plugin pair (consent at
 * the same chain roots), or a service account.
 *
 * One transaction makes `/t` and `/t/m`, then one transaction makes each chain, so a big seed fits
 * the limits of one transaction.
 */
async function seed_deep_chains(
	f: Awaited<ReturnType<typeof fixture>>,
	args: {
		chains: Array<{ name: string; depth: number }>;
		hits: number;
		principal: "user" | "plugin_pair" | "service_account";
	},
) {
	const { chains, hits, principal } = args;
	const member = await add_member(f);
	const installationId = principal === "plugin_pair" ? await insert_installation({ t: f.t, db: f.db }) : null;
	const pairId = installationId
		? await f.t.run(async (ctx) => {
				const installation = (await ctx.db.get("plugins_workspace_installations", installationId))!;
				const membership = (await ctx.db.get("organizations_workspaces_users", member.membershipId))!;
				const membershipLifetime = await organizations_membership_lifetimes_db_ensure(ctx, membership);
				return (await plugins_file_grants_db_ensure_pair(ctx, { installation, membership, membershipLifetime }))._id;
			})
		: null;

	// Keep this synthetic access chain, while creating normal content owners for its files.
	const with_seed = <T>(
		run: (seed: {
			ctx: MutationCtx;
			node: (fields: {
				parentId: Id<"files_nodes"> | "root";
				name: string;
				path: string;
				kind: "file" | "folder";
			}) => Promise<Id<"files_nodes">>;
			grant: (
				nodeId: Id<"files_nodes">,
				principal:
					| { principalKind: "user"; userId: Id<"users"> }
					| { principalKind: "service_account"; serviceAccountId: Id<"access_control_service_accounts"> },
			) => Promise<unknown>;
			grant_pair: (nodeId: Id<"files_nodes">) => Promise<void>;
		}) => Promise<T>,
	) =>
		f.t.run(async (ctx) => {
			const content = files_content_heads_db_wrap(ctx);
			const result = await run({
				ctx,
				node: (fields) =>
					content.db.insert("files_nodes", {
						...test_mocks.files.base(),
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						createdBy: f.db.userId,
						updatedBy: f.db.userId,
						...fields,
						sortName: files_sort_text_key(fields.name),
						treePath: fields.kind === "folder" ? `${fields.path}/` : fields.path,
						pathDepth: fields.path.split("/").length - 1,
					}),
				grant: (nodeId, principal) =>
					ctx.db.insert("access_control_permission_grants", {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						resourceKind: "file",
						resourceId: String(nodeId),
						...principal,
						permission: "content.read",
						createdAt: 1,
						updatedAt: 1,
					}),
				grant_pair: async (nodeId) => {
					if (!pairId) return;
					await ctx.db.insert("plugins_file_consents", {
						organizationId: f.db.organizationId,
						workspaceId: f.db.workspaceId,
						pairId,
						rootNodeId: nodeId,
						requestedLevel: "read",
						appliedLevel: "read",
						open: true,
						revision: 1,
						state: "applied",
						endedReason: null,
						createdAt: 1,
						updatedAt: 1,
					});
				},
			});
			await content.flush();
			return result;
		});

	const base = await with_seed(async ({ ctx, node, grant, grant_pair }) => {
		const strangerId = await ctx.db.insert("users", { clerkUserId: null });
		// The member's grants go to the service account instead, when it is the reader.
		const reader =
			principal === "service_account"
				? {
						principalKind: "service_account" as const,
						serviceAccountId: await ctx.db.insert("access_control_service_accounts", {
							organizationId: f.db.organizationId,
							workspaceId: f.db.workspaceId,
							name: "Reader",
							createdBy: f.db.userId,
							createdAt: 1,
							updatedAt: 1,
							revokedAt: null,
						}),
					}
				: { principalKind: "user" as const, userId: member.userId };
		const tId = await node({ parentId: "root", name: "t", path: "/t", kind: "folder" });
		await ctx.db.patch("files_nodes", tId, {
			isRestrictedScopeRoot: true,
			restrictedScopeNodeId: tId,
			parentScopeNodeId: null,
		});
		const mId = await node({ parentId: tId, name: "m", path: "/t/m", kind: "folder" });
		await ctx.db.patch("files_nodes", mId, {
			restrictedScopeNodeId: tId,
			extendedScopeNodeId: mId,
			parentExtendedScopeNodeId: null,
		});
		await grant(mId, reader);
		await grant_pair(mId);
		return { strangerId, reader, tId, mId };
	});
	const { strangerId, reader, tId, mId } = base;

	for (const chain of chains) {
		await with_seed(async ({ ctx, node, grant, grant_pair }) => {
			let parent = { _id: mId, path: "/t/m" };
			for (let depth = 0; depth < chain.depth; depth++) {
				const name = depth === 0 ? chain.name : "a";
				const path = `${parent.path}/${name}`;
				const nodeId = await node({ parentId: parent._id, name, path, kind: "folder" });
				await ctx.db.patch("files_nodes", nodeId, {
					restrictedScopeNodeId: tId,
					extendedScopeNodeId: nodeId,
					parentExtendedScopeNodeId: parent._id,
					ancestor2: mId,
				});
				await grant(nodeId, depth === 0 ? reader : { principalKind: "user", userId: strangerId });
				if (depth === 0) await grant_pair(nodeId);
				parent = { _id: nodeId, path };
			}
			for (let index = 0; index < hits; index++) {
				const name = `hit-${chain.name}-${index}.md`;
				// A restricted folder with no grant: the reader cannot open it. Only a folder can be
				// restricted, and a plugin's consent covers every file in its folder's area, so a locked
				// hit for every reader is a folder.
				const nodeId = await node({ parentId: parent._id, name, path: `${parent.path}/${name}`, kind: "folder" });
				await ctx.db.patch("files_nodes", nodeId, {
					isRestrictedScopeRoot: true,
					restrictedScopeNodeId: nodeId,
					parentScopeNodeId: tId,
					ancestor2: mId,
				});
			}
		});
	}

	const subject = pairId
		? { kind: "plugin_pair" as const, pairId }
		: reader.principalKind === "service_account"
			? { kind: "service_account" as const, serviceAccountId: reader.serviceAccountId }
			: { kind: "user" as const, userId: member.userId, plugin: null };
	return { ...member, subject };
}

describe("internal_search_name_saved", () => {
	async function search(
		f: Awaited<ReturnType<typeof fixture>>,
		member: Awaited<ReturnType<typeof seed_deep_chains>>,
		args: { overlay: boolean; numItems: number; cursor: string | null },
	) {
		return await member.as.run(async (ctx) => {
			const before = await ctx.meta.getTransactionMetrics();
			const result = await ctx.runQuery(internal.files_visible.internal_search_name_saved, {
				organizationId: f.db.organizationId,
				workspaceId: f.db.workspaceId,
				visibilityUserId: member.userId,
				subject: member.subject,
				...(args.overlay ? { overlayUserId: member.userId } : {}),
				folderPath: "/t/m",
				query: "hit",
				numItems: args.numItems,
				cursor: args.cursor,
			});
			const after = await ctx.meta.getTransactionMetrics();
			if (result._nay) throw new Error(result._nay.message);
			return { ...result._yay, ranges: after.databaseQueries.used - before.databaseQueries.used };
		});
	}

	// The owner's reader resolves each hit's path within its own read limit, so its chain is shorter.
	// A plugin checks its pair's consent through the same saved chain.
	test.each([
		{ overlay: true, depth: 200, plugin: false },
		{ overlay: false, depth: 500, plugin: false },
		{ overlay: false, depth: 400, plugin: true },
	])("ten locked hits in one deep folder check the folder once (%o)", async ({ overlay, depth, plugin }) => {
		const f = await fixture();
		const member = await seed_deep_chains(f, {
			chains: [{ name: "x", depth }],
			hits: 10,
			principal: plugin ? "plugin_pair" : "user",
		});

		const result = await search(f, member, { overlay, numItems: 100, cursor: null });
		expect(result.retrySmaller).toBe(false);
		expect(result.items.map((item) => [item.name, item.locked]).toSorted()).toEqual(
			Array.from({ length: 10 }, (_, index) => [`hit-x-${index}.md`, true]).toSorted(),
		);
		expect(result.ranges).toBeLessThan(4_096);
	});

	// Without the reader, the checks of x and y end under the 3,000 row budget, so a third deep check
	// would pass 4,096.
	test.each([
		{ overlay: true, depths: [200, 100, 200], plugin: false },
		{ overlay: false, depths: [500, 220, 500], plugin: false },
		{ overlay: false, depths: [500, 220, 500], plugin: true },
		// After the 180-level check, a plugin's 500-level check would pass 4,096. So it waits for the
		// next call.
		{ overlay: false, depths: [180, 500, 1], plugin: true },
	])("locked hits in three deep folders never pass the Convex limit (%o)", async ({ overlay, depths, plugin }) => {
		const f = await fixture();
		const chains = ["x", "y", "z"].map((name, index) => ({ name, depth: depths[index]! }));
		const member = await seed_deep_chains(f, { chains, hits: 1, principal: plugin ? "plugin_pair" : "user" });

		// First parent checks that may not fit one call end the page, and it is asked again smaller,
		// like `files_pending_overlay_search_name` does. No call passes the limit, and every hit shows.
		const names: string[] = [];
		let numItems = 100;
		let cursor: string | null = null;
		for (let call = 0; call < 20; call++) {
			const result = await search(f, member, { overlay, numItems, cursor });
			expect(result.ranges).toBeLessThan(4_096);
			if (result.retrySmaller) {
				numItems = Math.max(1, Math.floor(numItems / 2));
				continue;
			}
			names.push(...result.items.map((item) => item.name));
			expect(result.items.every((item) => item.locked)).toBe(true);
			if (result.isDone) break;
			cursor = result.continueCursor;
		}
		expect(names.toSorted()).toEqual(["hit-x-0.md", "hit-y-0.md", "hit-z-0.md"]);
	});
});

describe("files_metadata.recheck_query_page", () => {
	// The final check of a `files/query` page runs in batches of 10 items, like the detail reads. The
	// worst case is a search page: each item at depth 64 under its own "Add people" chain, so no
	// access answer is shared between items. A Move that holds every folder adds a placement read per
	// folder. The detail read asks for the most fields a page allows. A field the item does not have
	// costs the same reads as one it has.
	test.each(["user", "service_account", "plugin_pair"] as const)(
		"one batch of the final check and of the detail reads fits one query at depth 64 (%s)",
		async (principal) => {
			const f = await fixture({ transactionLimits: true });
			const chains = Array.from({ length: 50 }, (_, index) => ({ name: `c${index}`, depth: 62 }));
			const member = await seed_deep_chains(f, { chains, hits: 0, principal });
			const items = await f.t.run(async (ctx) =>
				(await ctx.db.query("files_nodes").collect()).filter((node) => node.pathDepth === 64),
			);
			expect(items).toHaveLength(50);
			const start = (await f.t.run(async (ctx) =>
				(await ctx.db.query("files_nodes").collect()).find((node) => node.path === "/t/m"),
			))!;

			const cost = async (read: (ctx: ActionCtx) => Promise<number>) =>
				await f.t.run(async (ctx) => {
					const before = await ctx.meta.getTransactionMetrics();
					const count = await read(ctx as unknown as ActionCtx);
					const after = await ctx.meta.getTransactionMetrics();
					return {
						count,
						queries: after.databaseQueries.used - before.databaseQueries.used,
						documents: after.documentsRead.used - before.documentsRead.used,
						bytes: after.bytesRead.used - before.bytesRead.used,
					};
				});
			const scope = { organizationId: f.db.organizationId, workspaceId: f.db.workspaceId, subject: member.subject };
			const fields = Array.from({ length: files_metadata_QUERY_FIELDS_MAX }, (_, index) => `metadata.key${index}`);
			const measure = async (nodeIds: Array<Id<"files_nodes">>) => ({
				recheck: await cost(
					async (ctx) =>
						(
							await ctx.runQuery(internal.files_metadata.recheck_query_page, {
								...scope,
								folder: { nodeId: start._id, path: start.path },
								nodeIds,
							})
						).nodeIds.length,
				),
				detail: await cost(
					async (ctx) =>
						(
							await ctx.runQuery(internal.files_metadata.get_query_items, {
								...scope,
								nodeIds,
								fields,
							})
						).length,
				),
			});
			const batch = items.slice(0, 10).map((item) => item._id);
			const plain = await measure(batch);

			// Hold every folder in one Move, so each folder read goes through its Move place.
			const folders = await f.t.run(async (ctx) =>
				(await ctx.db.query("files_nodes").collect())
					.filter((node) => node.path.startsWith("/t"))
					.map((node) => node._id),
			);
			const cohortId = await f.t.run(async (ctx) =>
				test_db_hold_move_slot(ctx, {
					organizationId: f.db.organizationId,
					workspaceId: f.db.workspaceId,
					userId: f.db.userId,
					membershipId: f.db.membershipId,
				}),
			);
			for (let index = 0; index < folders.length; index += 200) {
				await f.t.run(async (ctx) => {
					for (const nodeId of folders.slice(index, index + 200)) {
						const {
							_id,
							_creationTime,
							createdBy: _createdBy,
							readOnly: _readOnly,
							readOnlyDecisionId: _readOnlyDecisionId,
							moveCohortId: _moveCohortId,
							scopeOpId: _scopeOpId,
							...header
						} = (await ctx.db.get("files_nodes", nodeId))!;
						for (const view of ["before", "after"] as const) {
							await ctx.db.insert("files_saved_places", {
								...header,
								organizationId: f.db.organizationId,
								workspaceId: f.db.workspaceId,
								cohortId,
								view,
								nodeId,
								nodeCreationTime: _creationTime,
								contentId: null,
							});
						}
						await ctx.db.patch("files_nodes", nodeId, { moveCohortId: cohortId });
					}
				});
			}
			const moved = await measure(batch);

			// Measured on 2026-12-14, queries per batch of 10 (limit 4,096), final check / detail read
			// with 12 fields:
			// - person: 2,483 / 2,601; with the Move 3,747 / 3,981 (about 2.2 MB and 1,900 documents);
			// - service account: 1,260 / 1,378; with the Move 2,526 / 2,760;
			// - plugin pair: 96 / 215; with the Move 242 / 479.
			// One query for all 50 items would pass the limit for a person or a service account. The
			// detail read reads the index view once: read again per field, it passed the limit here.
			for (const { recheck, detail } of [plain, moved]) {
				expect(recheck.count).toBe(10);
				expect(detail.count).toBe(10);
				expect(recheck.queries, JSON.stringify(recheck)).toBeLessThan(4_096);
				expect(detail.queries, JSON.stringify(detail)).toBeLessThan(4_096);
			}
		},
		600_000,
	);
});

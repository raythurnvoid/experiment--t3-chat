import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { files_metadata_db_write_entries } from "./files_metadata_db.ts";
import { insert_installation } from "./files_share_links.setup.test.ts";
import { insert_tree_node, seed_folder_table, seed_tree_access_fixture } from "./files_nodes.setup.test.ts";
import { organizations_membership_lifetimes_db_ensure } from "./organizations_membership_lifetimes.ts";
import { test_convex, test_db_hold_move_slot, test_finish_file_index, test_run_with_flush } from "./setup.test.ts";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("tree page read budgets", () => {
	test("a field page reads the same docs with ten times as many unrelated entries", async () => {
		const f = await seed_folder_table();
		const ids = await f.insert_children(["a", "b", "c"].map((name) => ({ name, kind: "file", updatedAt: 1 })));
		await f.set_metadata(ids.map((id) => [id, [{ key: "status", value: "open" }]]));
		const args = {
			kind: "file" as const,
			sort: { field: "name", direction: "asc" as const },
			filter: { kind: "text", field: "metadata.status", op: "is", value: "open" } as const,
			paginationOpts: { numItems: 3, cursor: null },
		};
		const read = async () => {
			const page = await f.read_page(args);
			expect(page.page.map((row) => row._id)).toEqual(ids);
			expect(page.directoryView).toBeNull();
			return await f.read_page_cost(args);
		};
		const baseline = await read();
		const other = await f.insert_child({ name: "other", kind: "folder", updatedAt: 1 });
		await f.t.run(async (ctx) => {
			const field = (await ctx.db.query("files_metadata_docs").collect()).find((doc) => doc.docKind === "field")!;
			if (field.sourceKind !== "committed" || field.docKind !== "field") throw new Error("Missing status field");
			const { _id, _creationTime, ...doc } = field;
			// More than one page on both sides of the match. Stale copies still point at an old parent.
			for (let i = 0; i < 30; i++) {
				const sortValue = i % 2 === 0 ? "closed" : "pending";
				await ctx.db.insert("files_metadata_docs", { ...doc, sortValue });
				await ctx.db.insert("files_metadata_docs", { ...doc, parentId: other });
				await ctx.db.insert("files_metadata_docs", { ...doc, fieldPath: i % 2 === 0 ? "metadata.a" : "metadata.z" });
				await ctx.db.insert("files_metadata_docs", { ...doc, nodeKind: "folder", fileNodeId: other });
			}
		});
		expect(await read()).toEqual(baseline);
		await f.t.run((ctx) => test_db_hold_move_slot(ctx, f.db));
		const busy = await read();
		expect(busy.ranges).toBeLessThanOrEqual(baseline.ranges + 2);
		expect(busy.documents).toBeLessThanOrEqual(baseline.documents + 2);
	});

	// Only folders can be restricted, so the restricted case lists folders.
	test.each([false, true])("page guards cover saved views (restricted %s)", async (restricted) => {
		const t = test_convex();
		const f = await seed_tree_access_fixture(t);
		const installationId = await insert_installation({ t, db: f.owner });
		const { parentId, ids, serviceAccountId, pairId } = await test_run_with_flush(t, async (ctx) => {
			const now = Date.now();
			const folder = (parentId: Id<"files_nodes">, path: string, scope?: Id<"files_nodes"> | "self") =>
				insert_tree_node({ ctx, owner: f.owner, parentId, path, kind: "folder", scope });
			const areaId = await folder(f.nodes.openId, "/open/budget", "self");
			const addedId = await folder(areaId, "/open/budget/d", areaId);
			await ctx.db.patch("files_nodes", addedId, { extendedScopeNodeId: addedId, parentExtendedScopeNodeId: null });
			await ctx.db.insert("access_control_permission_grants", {
				organizationId: f.owner.organizationId,
				workspaceId: f.owner.workspaceId,
				resourceKind: "file",
				resourceId: String(addedId),
				principalKind: "role",
				role: "member",
				permission: "content.read",
				createdAt: now,
				updatedAt: now,
			});
			// A service account reads the same folder through its own grant.
			const serviceAccountId = await ctx.db.insert("access_control_service_accounts", {
				organizationId: f.owner.organizationId,
				workspaceId: f.owner.workspaceId,
				name: "budget-reader",
				createdBy: f.owner.userId,
				createdAt: now,
				updatedAt: now,
				revokedAt: null,
			});
			await ctx.db.insert("access_control_permission_grants", {
				organizationId: f.owner.organizationId,
				workspaceId: f.owner.workspaceId,
				resourceKind: "file",
				resourceId: String(addedId),
				principalKind: "service_account",
				serviceAccountId,
				permission: "content.read",
				createdAt: now,
				updatedAt: now,
			});
			// A plugin page of the admin reads the same folder through the admin's choice of it.
			const admin = (await ctx.db.get("organizations_workspaces_users", f.admin.membershipId))!;
			const pairId = await ctx.db.insert("plugins_file_pairs", {
				organizationId: f.owner.organizationId,
				workspaceId: f.owner.workspaceId,
				installationId,
				userId: f.admin.userId,
				membershipId: f.admin.membershipId,
				membershipLifetime: await organizations_membership_lifetimes_db_ensure(ctx, admin),
				createdAt: now,
			});
			await ctx.db.insert("plugins_file_consents", {
				organizationId: f.owner.organizationId,
				workspaceId: f.owner.workspaceId,
				pairId,
				rootNodeId: addedId,
				requestedLevel: "read",
				appliedLevel: "read",
				open: true,
				revision: 1,
				state: "applied",
				endedReason: null,
				createdAt: now,
				updatedAt: now,
			});
			const parentId = await folder(addedId, "/open/budget/d/f", areaId);
			await ctx.db.patch("files_nodes", parentId, {
				extendedScopeNodeId: parentId,
				parentExtendedScopeNodeId: addedId,
			});
			const ids: Id<"files_nodes">[] = [];
			for (let index = 0; index < 6; index++) {
				const nodeId = await insert_tree_node({
					ctx,
					owner: f.owner,
					parentId,
					path: restricted ? `/open/budget/d/f/a-${index}` : `/open/budget/d/f/a-${index}.md`,
					kind: restricted ? "folder" : "file",
					scope: restricted ? "self" : areaId,
				});
				if (restricted) {
					// Read through the second role.
					for (const principal of [{ principalKind: "role", role: "member" }] as const) {
						await ctx.db.insert("access_control_permission_grants", {
							organizationId: f.owner.organizationId,
							workspaceId: f.owner.workspaceId,
							resourceKind: "file",
							resourceId: String(nodeId),
							...principal,
							permission: "content.read",
							createdAt: now,
							updatedAt: now,
						});
					}
				} else {
					// The parent gained added people, but its scope job has not reached these files.
					await ctx.db.patch("files_nodes", nodeId, {
						extendedScopeNodeId: nodeId,
						parentExtendedScopeNodeId: addedId,
					});
				}
				await files_metadata_db_write_entries(ctx, {
					fileNode: (await ctx.db.get("files_nodes", nodeId))!,
					entries: [{ key: "status", value: "open" }],
				});
				ids.push(nodeId);
			}
			return { parentId, ids, serviceAccountId, pairId };
		});
		for (const id of ids) await test_finish_file_index(t, id);

		// Observe the real guard without changing pagination or access checks. Six files measure the
		// per-file cost; extrapolating to the guard avoids a slow fixture with hundreds of files.
		const treeDb = await import("./files_tree_db.ts");
		const split = vi.spyOn(treeDb, "files_tree_db_page_needs_split");
		let view: "before" | "after" | null = null;
		let cohortId: Id<"files_move_cohorts"> | null = null;
		let generation: 0 | string = 0;
		const check = async (
			field: "tree" | "name" | "metadata.status" | "query" | "query_account" | "query_pair" | "roots",
			stream: "normal" | "cohort",
			owner = false,
		) => {
			const member = owner ? f.owner : f.admin;
			const as = owner ? f.asOwner : f.asAdmin;
			const read = (numItems: number) =>
				as.run(async (ctx) => {
					split.mockClear();
					const before = await ctx.meta.getTransactionMetrics();
					// Nested queries share the caller's read budget too.
					await ctx.db.get("users", member.userId);
					await ctx.db.get("organizations_workspaces_users", member.membershipId);
					const common = {
						membershipId: member.membershipId,
						parentId,
						kind: restricted ? ("folder" as const) : ("file" as const),
						stream,
						paginationOpts: { numItems, cursor: null },
					};
					const sorted = {
						...common,
						sort: [{ field: field === "name" ? ("name" as const) : "metadata.status", direction: "asc" as const }],
						filter: null,
						namePrefix: null,
						segment: "value" as const,
					};
					const result =
						field === "tree"
							? await ctx.runQuery(api.files_tree.list_tree_children, { ...common, restricted })
							: field === "roots"
								? await ctx.runQuery(api.files_tree.list_tree_shared_roots, {
										membershipId: member.membershipId,
										principalIndex: 2,
										paginationOpts: common.paginationOpts,
										...(cohortId && view
											? {
													savedStream:
														stream === "normal"
															? { kind: "normal" as const, generation }
															: { kind: "cohort" as const, generation, cohortId, view },
												}
											: {}),
									})
								: field === "query" || field === "query_account" || field === "query_pair"
									? {
											// The `/api/v1/files/query` folder read uses the same page helper and guard.
											page: (await ctx.runQuery(internal.files_tree.list_children_by_field, {
												organizationId: f.owner.organizationId,
												workspaceId: f.owner.workspaceId,
												subject:
													field === "query_account"
														? { kind: "service_account", serviceAccountId }
														: field === "query_pair"
															? { kind: "plugin_pair", pairId }
															: { kind: "user", userId: member.userId, plugin: null },
												folderId: parentId,
												field: "metadata.status",
												match: null,
												order: "asc",
												source:
													stream === "cohort" && cohortId && view
														? { kind: "cohort", generation, cohortId, view }
														: { kind: "normal", generation },
												seek: { lastKey: null, phase: 0 },
												numItems,
											}))!.rows.map((row) => ({ _id: row.nodeId })),
										}
									: await ctx.runQuery(api.files_tree.list_tree_children_sorted, { ...sorted, restricted });
					const after = await ctx.meta.getTransactionMetrics();
					expect(result.page.map((node) => node._id)).toEqual(ids.slice(0, numItems));
					expect(split).toHaveBeenCalledOnce();
					return { ranges: after.databaseQueries.used - before.databaseQueries.used, guard: split.mock.calls[0]![1] };
				});
			const one = await read(1);
			const six = await read(6);
			const perFile = (six.ranges - one.ranges) / 5;
			const fixed = one.ranges - perFile;
			expect(perFile).toBeGreaterThan(0);
			expect
				.soft(
					fixed + six.guard * perFile,
					`${field}, ${stream}, ${view ?? "ordinary"}, owner ${owner}: ${perFile} reads/file, guard ${six.guard}, fixed ${fixed}`,
				)
				.toBeLessThanOrEqual(3000);
		};
		const check_stream = async (stream: "normal" | "cohort") => {
			await check("tree", stream);
			await check("name", stream);
			if (!restricted) {
				await check("metadata.status", stream);
				await check("query", stream);
				await check("query_account", stream);
				await check("query_pair", stream);
			}
			if (restricted) {
				await check("tree", stream, true);
				await check("name", stream, true);
				await check("roots", stream);
			}
		};
		await check_stream("normal");

		cohortId = await t.run(async (ctx) => {
			const cohortId = await test_db_hold_move_slot(ctx, f.owner);
			for (const nodeId of ids) {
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
						organizationId: f.owner.organizationId,
						workspaceId: f.owner.workspaceId,
						cohortId,
						view,
						nodeId,
						nodeCreationTime: _creationTime,
						contentId: null,
					});
				}
				await ctx.db.patch("files_nodes", nodeId, { moveCohortId: cohortId });
			}
			return cohortId;
		});
		generation = (await f.asOwner.query(api.files_tree.get_workspace_move_view, {
			membershipId: f.owner.membershipId,
		}))!.generation;
		view = "before";
		// Move reserves nodes before it copies their metadata and share docs. Normal index docs can
		// therefore load expensive Move nodes too.
		if (restricted) await check("roots", "normal");
		else await check("metadata.status", "normal");
		await t.run(async (ctx) => {
			for (const table of ["files_metadata_docs", "files_share_rows"] as const) {
				for (const { _id, _creationTime: _creationTime, ...doc } of await ctx.db.query(table).collect()) {
					const nodeId = "fileNodeId" in doc ? doc.fileNodeId : "nodeId" in doc ? doc.nodeId : undefined;
					if (!nodeId || !ids.includes(nodeId)) continue;
					await ctx.db.patch(table, _id, { moveView: { cohortId: cohortId!, view: "before" } });
					await ctx.db.insert(table, { ...doc, moveView: { cohortId: cohortId!, view: "after" } });
				}
			}
		});
		await check_stream("cohort");
		await t.run(async (ctx) => {
			await ctx.db.patch("files_move_cohorts", cohortId!, { visibleView: "after", publishedAt: Date.now() });
			const slot = (await ctx.db
				.query("files_move_workspace_slots")
				.withIndex("by_workspace", (q) =>
					q.eq("organizationId", f.owner.organizationId).eq("workspaceId", f.owner.workspaceId),
				)
				.unique())!;
			await ctx.db.patch("files_move_workspace_slots", slot._id, { visibleView: "after" });
		});
		view = "after";
		generation = (await f.asOwner.query(api.files_tree.get_workspace_move_view, {
			membershipId: f.owner.membershipId,
		}))!.generation;
		await check_stream("cohort");
	});
});

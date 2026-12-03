import { defineCommand, type Command } from "just-bash/browser";
import { internal } from "../convex/_generated/api.js";
import type { ActionCtx } from "../convex/_generated/server.js";
import type { files_nodes_list_subtree_Result } from "../convex/files_nodes.ts";
import { Result } from "common/errors-as-values-utils.ts";
import {
	bash_APP_MOUNT_PATH,
	bash_DbFilesPermissionDeniedError,
	bash_EXTERNAL_MOUNTS_ROOT,
	bash_clamp_listing_page_limit,
	bash_create_glob_syntax_unsupported_message,
	bash_cursor_id_create,
	bash_cursor_id_resolve,
	bash_get_db_file_byte_size,
	bash_external_mounts_fan_out_paginate,
	bash_external_mounts_fan_out_db_files_path,
	bash_GLOB_METACHARACTER_REGEX,
	bash_LISTING_DEFAULT_LIMIT,
	bash_LISTING_MAX_LIMIT,
	bash_parse_limit,
	bash_parse_simple_extension_glob,
	bash_read_option_value,
	bash_resolve_path,
	bash_shell_arg_quote,
	bash_COMMAND_EXIT_FAILURE,
	bash_COMMAND_EXIT_USAGE,
	bash_resolve_db_files_shell_path,
	type bash_DbFilesRoots,
} from "./bash-utils.ts";
import { bash_command_build_builtin_delegation_args, bash_delegate_builtin_command } from "./bash-delegate.ts";
import { files_pending_overlay_list } from "./files-pending-overlay.ts";

const PATH_OPERAND_MAX = 20;
const BUILTIN_OPTIONS_WITH_VALUES = new Set<string>();
const USAGE =
	"Usage: ls [-1aApFdlrRt] [--limit N] [--cursor CURSOR] [PATH|DIR/*.EXT ...]\n" +
	"App *.EXT patterns print full paths for direct files in name order. Extension case is ignored. Dot files match. Quotes are optional. Use this form without -t or -R.\n";

function parse_args(args: string[]) {
	let limitValue: string | undefined;
	let cursor: string | null = null;
	const paths: string[] = [];
	let unsupportedDbFilesOption: string | null = null;
	let recursive = false;
	let directory = false;
	let reverse = false;
	let long = false;
	let time = false;
	let optionsEnded = false;

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (optionsEnded) {
			paths.push(arg);
			continue;
		}
		if (arg === "--") {
			optionsEnded = true;
			continue;
		}
		if (arg === "--limit") {
			const value = bash_read_option_value("ls", args, index, "--limit");
			if (value._nay) return value;
			limitValue = value._yay.value;
			index++;
			continue;
		}
		if (arg.startsWith("--limit=")) {
			limitValue = arg.slice("--limit=".length);
			continue;
		}
		if (arg === "--cursor") {
			const value = bash_read_option_value("ls", args, index, "--cursor");
			if (value._nay) return value;
			cursor = value._yay.value;
			index++;
			continue;
		}
		if (arg.startsWith("--cursor=")) {
			cursor = arg.slice("--cursor=".length);
			continue;
		}
		if (arg === "--recursive") {
			recursive = true;
			continue;
		}
		if (arg === "--directory") {
			directory = true;
			continue;
		}
		if (arg === "--reverse") {
			reverse = true;
			continue;
		}
		if (arg === "--classify") {
			continue;
		}
		if (arg === "--indicator-style") {
			const value = bash_read_option_value("ls", args, index, "--indicator-style");
			if (value._nay) return value;
			if (value._yay.value !== "slash") {
				unsupportedDbFilesOption ??= `--indicator-style=${value._yay.value}`;
			}
			index++;
			continue;
		}
		if (arg.startsWith("--indicator-style=")) {
			const value = arg.slice("--indicator-style=".length);
			if (value !== "slash") {
				unsupportedDbFilesOption ??= arg;
			}
			continue;
		}
		if (arg === "--sort") {
			const value = bash_read_option_value("ls", args, index, "--sort");
			if (value._nay) return value;
			if (value._yay.value === "time" || value._yay.value === "mtime") {
				time = true;
			} else if (value._yay.value !== "name") {
				unsupportedDbFilesOption ??= `--sort=${value._yay.value}`;
			}
			index++;
			continue;
		}
		if (arg.startsWith("--sort=")) {
			const value = arg.slice("--sort=".length);
			if (value === "time" || value === "mtime") {
				time = true;
			} else if (value !== "name") {
				unsupportedDbFilesOption ??= arg;
			}
			continue;
		}
		if (arg.startsWith("--")) {
			unsupportedDbFilesOption ??= arg;
			continue;
		}
		if (arg.startsWith("-") && arg !== "-") {
			for (const flag of arg.slice(1)) {
				if (flag === "1" || flag === "a" || flag === "A" || flag === "p" || flag === "F") {
					continue;
				}
				if (flag === "d") {
					directory = true;
					continue;
				}
				if (flag === "r") {
					reverse = true;
					continue;
				}
				if (flag === "R") {
					recursive = true;
					continue;
				}
				if (flag === "l") {
					long = true;
					continue;
				}
				if (flag === "t") {
					time = true;
					continue;
				}
				unsupportedDbFilesOption ??= `-${flag}`;
			}
			continue;
		}
		paths.push(arg);
	}

	// 100 rows of `ls -l -R` (long rows with full paths) measure about 24 KiB, the inline tool output
	// limit. Over it the model sees only the start and the end, so this mode pages by 50.
	const limit = bash_parse_limit({
		command: "ls",
		value: limitValue,
		defaultLimit: bash_LISTING_DEFAULT_LIMIT,
		maxLimit: long && recursive && !directory ? 50 : bash_LISTING_MAX_LIMIT,
	});
	if (limit._nay) {
		return limit;
	}
	if (paths.length > PATH_OPERAND_MAX) {
		return Result({ _nay: { message: `ls: app file listings support at most ${PATH_OPERAND_MAX} path operands` } });
	}

	if (cursor != null && cursor.trim() === "") {
		cursor = null;
	}
	if (cursor != null && paths.length > 1) {
		return Result({ _nay: { message: "ls: --cursor can only continue one listing target" } });
	}

	return Result({
		_yay: {
			paths,
			limit: limit._yay.limit,
			limitNote: limit._yay.note,
			cursor,
			unsupportedDbFilesOption,
			recursive,
			directory,
			reverse,
			long,
			time,
		} as const,
	});
}

function format_item(args: {
	kind: "folder" | "file";
	updatedAt: number;
	updatedBy?: string;
	contentType?: string | null;
	size: number | null;
	locked?: boolean;
	display: string;
	long: boolean;
}) {
	const display = args.kind === "folder" && !args.display.endsWith("/") ? `${args.display}/` : args.display;
	if (!args.long) {
		return display;
	}
	const fields = [args.kind, new Date(args.updatedAt).toISOString()];
	// Exact bytes, like `stat`. A folder has no size. A file whose size is not known yet (a new file that
	// is still preparing) shows `size=-`.
	if (args.kind === "file") {
		fields.push(`size=${args.size ?? "-"}`);
	}
	fields.push(`updatedBy=${args.updatedBy ?? "-"}`);
	if (args.contentType != null) {
		fields.push(`contentType=${args.contentType}`);
	}
	// A locked item is listed, but it cannot be opened. Its row has no author.
	if (args.locked) {
		fields.push("access=locked");
	}
	fields.push(display);
	return fields.join("\t");
}

function build_continuation(args: {
	parsed: NonNullable<ReturnType<typeof parse_args>["_yay"]>;
	absoluteShellPath: string;
	cursor: string;
}) {
	const continuationParts = ["Next page:", "ls"];
	if (args.parsed.long) {
		continuationParts.push("-l");
	}
	if (args.parsed.reverse) {
		continuationParts.push("-r");
	}
	if (args.parsed.time) {
		continuationParts.push("-t");
	}
	if (args.parsed.recursive && !args.parsed.directory) {
		continuationParts.push("-R");
	}
	continuationParts.push("--limit", String(args.parsed.limit), "--cursor", bash_shell_arg_quote(args.cursor));
	continuationParts.push(bash_shell_arg_quote(args.absoluteShellPath));
	return continuationParts.join(" ");
}

// The explicit `Command` return type breaks a type-inference cycle: the handler's inferred
// type would otherwise flow through internal.* into the bash action and back into this command.
export function bash_ls_command_create(ctx: ActionCtx, dbFilesRoots: bash_DbFilesRoots): Command {
	return defineCommand("ls", async (args, commandCtx) => {
		const parsed = parse_args(args);
		if (parsed._nay) {
			return {
				stdout: "",
				stderr: `${parsed._nay.message}\n${USAGE}`,
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}

		// AI agents commonly hallucinate `--next-page`; reject it after parse
		// validation so malformed real options still report their normal errors.
		if (args.includes("--next-page")) {
			return {
				stdout: "",
				stderr:
					"ls: --next-page is not supported\n" +
					"Copy the exact `Next page: ls --limit N --cursor ... <path>` command from the previous ls output.\n" +
					USAGE,
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}

		const targetInputs = parsed._yay.paths.length > 0 ? parsed._yay.paths : [undefined];

		// Turn each ls target into a shell path and classify it (workspace / mount / synthetic root / external).
		const targets = targetInputs.map((path) => {
			const glob = path == null ? null : bash_parse_simple_extension_glob(path);
			if (glob) {
				const folder = bash_resolve_path(commandCtx.cwd, glob.path ?? ".");
				const resolved = bash_resolve_db_files_shell_path(folder, dbFilesRoots);
				if (resolved.dbFilesPath != null) {
					return {
						inputPath: path,
						absoluteShellPath: folder,
						pathResolution: resolved,
						dbFilesPath: resolved.dbFilesPath,
						builtinOperand: path ?? ".",
						extensionGlob: glob.extension,
					};
				}
			}
			const absoluteShellPath = bash_resolve_path(commandCtx.cwd, path ?? commandCtx.cwd);
			const pathResolution = bash_resolve_db_files_shell_path(absoluteShellPath, dbFilesRoots);
			return {
				inputPath: path,
				absoluteShellPath,
				pathResolution,
				dbFilesPath: pathResolution.dbFilesPath,
				builtinOperand: path ?? ".",
			};
		});

		// Root and group listings also use bounded db pages.
		const hasDbFilesPathTarget = targets.some(
			(target) =>
				target.dbFilesPath != null ||
				target.pathResolution.kind === "external_mounts_root" ||
				target.pathResolution.kind === "external_mount_group",
		);

		if (hasDbFilesPathTarget && parsed._yay.unsupportedDbFilesOption != null) {
			const opt = parsed._yay.unsupportedDbFilesOption;
			const hint = `ls on db-files paths under ${bash_APP_MOUNT_PATH} or /.mounts supports name and time order only; use find/search for pattern and content discovery.`;
			return {
				stdout: "",
				stderr: `ls: unsupported option ${opt} for db-files paths under ${bash_APP_MOUNT_PATH} or /.mounts\n${hint}\n${USAGE}`,
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}

		let cursor: string | null = null;
		if (hasDbFilesPathTarget && parsed._yay.cursor != null) {
			const resolvedCursor = await bash_cursor_id_resolve(ctx, parsed._yay.cursor);
			if (resolvedCursor._nay) {
				return {
					stdout: "",
					stderr: `${resolvedCursor._nay.message}\n`,
					exitCode: bash_COMMAND_EXIT_FAILURE,
				};
			}
			cursor = resolvedCursor._yay;
		}

		if (targets.some((target) => target.extensionGlob !== undefined)) {
			// The update-time index has no extension bound.
			if (parsed._yay.time) {
				return {
					stdout: "",
					stderr:
						"ls: -t is not supported with a *.ext pattern for app file paths.\n" +
						"Use `ls -t <dir>` for the newest items, or `ls <dir>/*.ext` in name order.\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}
			if (parsed._yay.recursive) {
				return {
					stdout: "",
					stderr:
						"ls: -R is not supported with a *.ext pattern for app file paths.\n" +
						"Use `find <dir> --extension <ext> -type f` for the whole subtree.\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}
		}

		// There is no single indexed query for recursive subtree results ordered by
		// updatedAt, so reject instead of loading and sorting a whole tree in memory.
		if (hasDbFilesPathTarget && parsed._yay.time && parsed._yay.recursive && !parsed._yay.directory) {
			return {
				stdout: "",
				stderr:
					"ls -t -R is not supported for app file paths.\n" +
					"Use `ls -t <dir>` for immediate children, `find <dir> -mmin -N` for recent files in a subtree, or `find <dir>` for recursive path discovery.\n",
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}

		// A subtree with drafts reads in path order only: in reverse order a folder the user moved in
		// would come after its own rows. Saved-only mount listings can read it in reverse.
		if (
			parsed._yay.recursive &&
			parsed._yay.reverse &&
			!parsed._yay.directory &&
			targets.some((target) => target.dbFilesPath != null && target.pathResolution.fs.overlayUserId !== undefined)
		) {
			return {
				stdout: "",
				stderr:
					"ls -R -r is not supported for app file paths.\n" +
					"Use `ls -R <dir>` for the subtree in path order, or `ls -r <dir>` for one folder in reverse order.\n",
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}

		// Only *.ext maps to an indexed children read.
		for (const target of targets) {
			if (
				target.dbFilesPath != null &&
				target.extensionGlob === undefined &&
				target.inputPath != null &&
				bash_GLOB_METACHARACTER_REGEX.test(target.inputPath)
			) {
				return {
					stdout: "",
					stderr: bash_create_glob_syntax_unsupported_message("ls", target.inputPath),
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}
		}

		const sections: string[] = [];
		// A `--limit` over the maximum still lists, so say on stderr how many rows a page shows.
		let stderr = hasDbFilesPathTarget && parsed._yay.limitNote ? `${parsed._yay.limitNote}\n` : "";
		let exitCode = 0;
		for (let targetIndex = 0; targetIndex < targets.length; targetIndex++) {
			const target = targets[targetIndex];
			const dbFilesPath = target.dbFilesPath;
			if (
				!parsed._yay.directory &&
				(target.pathResolution.kind === "external_mounts_root" || target.pathResolution.kind === "external_mount_group")
			) {
				if (dbFilesRoots.externalMounts.mounts.size === 0) {
					stderr += `ls: cannot access '${target.absoluteShellPath}': No such file or directory\n`;
					exitCode = bash_COMMAND_EXIT_FAILURE;
					continue;
				}
				const basePath = target.pathResolution.basePath;
				if (parsed._yay.time) {
					stderr += "ls: time order needs one mount leaf; choose a folder under /.mounts/<mountName>/<volumeKey>\n";
					exitCode = bash_COMMAND_EXIT_USAGE;
					continue;
				}
				const fanOut = await bash_external_mounts_fan_out_paginate<{
					path: string;
					kind: "folder" | "file";
					updatedAt: number;
					updatedBy?: string;
					contentType?: string | null;
					contentByteSize?: number | null;
				}>({
					command: "ls",
					externalMounts: dbFilesRoots.externalMounts,
					basePath,
					order: parsed._yay.reverse ? "desc" : "asc",
					cursor,
					limit: parsed._yay.limit,
					groupItems: (mountName) => [{ path: `/${mountName}`, kind: "folder" as const, updatedAt: 0 }],
					runPage: async ({ mount, innerCursor, numItems }) => {
						if (!parsed._yay.recursive) {
							return {
								items:
									basePath === bash_EXTERNAL_MOUNTS_ROOT && mount.mountName != null
										? []
										: [
												{
													path: bash_external_mounts_fan_out_db_files_path({
														mount,
														storedPath: mount.fs.dbFilesRootPath,
														basePath,
													}),
													kind: "folder" as const,
													updatedAt: 0,
												},
											],
								continueCursor: "",
								isDone: true,
							};
						}
						const result = (await ctx.runQuery(internal.files_nodes.list_subtree, {
							agentSource: mount.fs.ctxData.agentSource,
							organizationId: mount.fs.ctxData.organizationId,
							workspaceId: mount.fs.ctxData.workspaceId,
							visibilityUserId: mount.fs.ctxData.userId,
							subject: { kind: "user", userId: mount.fs.ctxData.userId, plugin: null },
							folderPath: mount.fs.dbFilesRootPath,
							numItems,
							cursor: innerCursor,
							order: parsed._yay.reverse ? "desc" : "asc",
						})) as files_nodes_list_subtree_Result;
						return {
							items: result.page.map((item) => ({
								...item,
								path: bash_external_mounts_fan_out_db_files_path({ mount, storedPath: item.path, basePath }),
							})),
							continueCursor: result.continueCursor,
							isDone: result.isDone,
						};
					},
				});
				if (fanOut._nay) {
					stderr += `${fanOut._nay.message}\n`;
					exitCode = bash_COMMAND_EXIT_FAILURE;
					continue;
				}
				const lines = fanOut._yay.items.map((item) =>
					!parsed._yay.long && !parsed._yay.recursive
						? item.path.slice(1)
						: format_item({
								...item,
								size: item.contentByteSize ?? null,
								display: parsed._yay.recursive ? target.pathResolution.renderShellPath(item.path) : item.path.slice(1),
								long: parsed._yay.long,
							}),
				);
				// The Next page command goes to stderr, so `ls ... | wc -l` counts only entries.
				if (!fanOut._yay.isDone && fanOut._yay.continueCursor)
					stderr += `${build_continuation({
						parsed: parsed._yay,
						absoluteShellPath: target.absoluteShellPath,
						cursor: await bash_cursor_id_create(ctx, dbFilesRoots.app.fs.ctxData.userId, fanOut._yay.continueCursor),
					})}\n`;
				if (targets.length > 1) lines.unshift(`${target.absoluteShellPath}:`);
				if (lines.length > 0) sections.push(lines.join("\n"));
				continue;
			}

			if (dbFilesPath == null) {
				const builtinTargets = [target];
				while (
					targetIndex + 1 < targets.length &&
					targets[targetIndex + 1].dbFilesPath == null &&
					(parsed._yay.directory ||
						(targets[targetIndex + 1].pathResolution.kind !== "external_mounts_root" &&
							targets[targetIndex + 1].pathResolution.kind !== "external_mount_group"))
				) {
					targetIndex++;
					builtinTargets.push(targets[targetIndex]);
				}

				// Adjacent built-in targets can run as one delegated ls call. Stop the
				// batch before an app target so output order stays the same as input order.
				const result = await bash_delegate_builtin_command({
					command: "ls",
					args: bash_command_build_builtin_delegation_args(
						args,
						builtinTargets.map((builtinTarget) => builtinTarget.builtinOperand),
						{
							optionsWithValues: BUILTIN_OPTIONS_WITH_VALUES,
							pathsPosition: "afterOptions",
						},
					),
					commandCtx,
				});
				let stdout = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
				try {
					const stat = await commandCtx.fs.stat(target.absoluteShellPath);
					// A single built-in directory in a mixed ls still needs the heading
					// that multi-target ls would have printed.
					if (
						builtinTargets.length === 1 &&
						targets.length > 1 &&
						stat.isDirectory &&
						!parsed._yay.directory &&
						!parsed._yay.recursive
					) {
						stdout = stdout.length > 0 ? `${target.builtinOperand}:\n${stdout}` : `${target.builtinOperand}:`;
					}
				} catch {
					// Missing built-in targets already report through the delegated ls stderr.
				}
				if (stdout.length > 0) {
					sections.push(stdout);
				}
				stderr += result.stderr;
				if (result.exitCode !== 0) {
					exitCode = result.exitCode;
				}
				continue;
			}

			// A locked item shows like any item; a locked folder fails when the listing opens it.
			// GNU ls exits 2 for both "Permission denied" errors.
			const extensionGlob = target.extensionGlob;
			const listingPath =
				extensionGlob === undefined
					? target.absoluteShellPath
					: `${target.absoluteShellPath.replace(/\/$/, "")}/*.${extensionGlob}`;
			const missing = `ls: cannot access '${listingPath}': No such file or directory\n`;
			let dbFilesDoc;
			try {
				dbFilesDoc = await target.pathResolution.fs.getEntry(dbFilesPath, { allowLocked: true });
			} catch (error) {
				if (!(error instanceof bash_DbFilesPermissionDeniedError)) throw error;
				const operation = extensionGlob === undefined ? "access" : "open directory";
				stderr += `ls: cannot ${operation} '${target.absoluteShellPath}': Permission denied\n`;
				exitCode = bash_COMMAND_EXIT_USAGE;
				continue;
			}
			if (!dbFilesDoc || (extensionGlob !== undefined && dbFilesDoc.kind !== "folder")) {
				stderr += missing;
				if (exitCode === 0) {
					exitCode = bash_COMMAND_EXIT_FAILURE;
				}
				continue;
			}

			const lines: string[] = [];
			let hasNextPage = false;

			if (extensionGlob === undefined && (parsed._yay.directory || dbFilesDoc.kind === "file")) {
				// `-d` means "print the target itself"; files are also printed as a
				// single target instead of being treated as directories.
				if (parsed._yay.cursor != null) {
					return {
						stdout: "",
						stderr: `ls: --cursor can only continue a directory or recursive listing\n`,
						exitCode: bash_COMMAND_EXIT_USAGE,
					};
				}

				lines.push(
					format_item({
						kind: dbFilesDoc.kind,
						updatedAt: dbFilesDoc.updatedAt,
						updatedBy: dbFilesDoc.updatedBy,
						contentType: dbFilesDoc.contentType,
						size:
							parsed._yay.long && dbFilesDoc.kind === "file"
								? await bash_get_db_file_byte_size({ ctx, ctxData: target.pathResolution.ctxData, dbFilesDoc })
								: null,
						locked: dbFilesDoc.locked,
						display: target.absoluteShellPath,
						long: parsed._yay.long,
					}),
				);
			} else {
				const result = await files_pending_overlay_list(ctx, {
					agentSource: target.pathResolution.ctxData.agentSource,
					organizationId: target.pathResolution.ctxData.organizationId,
					workspaceId: target.pathResolution.ctxData.workspaceId,
					visibilityUserId: target.pathResolution.ctxData.userId,
					subject: { kind: "user", userId: target.pathResolution.ctxData.userId, plugin: null },
					overlayUserId: target.pathResolution.fs.overlayUserId,
					folderPath: dbFilesPath,
					mode: parsed._yay.recursive ? "subtree" : "children",
					...(extensionGlob === undefined ? {} : { kind: "file", lowercaseExtension: extensionGlob }),
					numItems: bash_clamp_listing_page_limit(parsed._yay.limit),
					cursor,
					orderBy: parsed._yay.time ? "updatedAt" : "name",
					order: parsed._yay.time ? (parsed._yay.reverse ? "asc" : "desc") : parsed._yay.reverse ? "desc" : "asc",
				});

				if (result._nay?.name === "permission_denied") {
					stderr += `ls: cannot open directory '${target.absoluteShellPath}': Permission denied\n`;
					exitCode = bash_COMMAND_EXIT_USAGE;
					continue;
				}
				if (result._nay) {
					stderr += `ls: ${result._nay.message}\n`;
					exitCode = bash_COMMAND_EXIT_FAILURE;
					continue;
				}

				// GNU ls lists a locked folder, prints this line for it and goes on (exit 1).
				for (const path of result._yay.denied ?? []) {
					stderr += `ls: cannot open directory '${target.pathResolution.renderShellPath(path)}': Permission denied\n`;
					if (exitCode === 0) exitCode = bash_COMMAND_EXIT_FAILURE;
				}
				lines.push(
					...result._yay.items.map((item) =>
						format_item({
							kind: item.kind,
							updatedAt: item.updatedAt,
							updatedBy: item.updatedBy,
							contentType: item.contentType,
							size: item.size,
							locked: item.locked,
							display:
								parsed._yay.recursive || extensionGlob !== undefined
									? target.pathResolution.renderShellPath(item.path)
									: item.name,
							long: parsed._yay.long,
						}),
					),
				);

				// The Next page command goes to stderr, so `ls ... | wc -l` counts only entries.
				if (!result._yay.isDone && result._yay.continueCursor !== null) {
					hasNextPage = true;
					stderr += `${build_continuation({
						parsed: parsed._yay,
						absoluteShellPath: listingPath,
						cursor: await bash_cursor_id_create(ctx, dbFilesRoots.app.fs.ctxData.userId, result._yay.continueCursor),
					})}\n`;
				}
			}

			// Real ls prints nothing for an empty folder. Say it on stderr, so the agent still sees it.
			if (lines.length === 0 && !hasNextPage) {
				if (extensionGlob === undefined) {
					stderr += targets.length > 1 ? `${target.absoluteShellPath}: (empty directory)\n` : "(empty directory)\n";
				} else if (cursor !== null) {
					stderr += "No matching files on this page.\n";
				} else {
					stderr += missing;
					if (exitCode === 0) exitCode = bash_COMMAND_EXIT_FAILURE;
				}
			}
			if (targets.length > 1 && dbFilesDoc.kind === "folder" && !parsed._yay.directory && extensionGlob === undefined) {
				lines.unshift(`${target.absoluteShellPath}:`);
			}
			if (lines.length > 0) sections.push(lines.join("\n"));
		}

		return {
			stdout: sections.length > 0 ? `${sections.join("\n\n")}\n` : "",
			stderr,
			exitCode,
		};
	});
}

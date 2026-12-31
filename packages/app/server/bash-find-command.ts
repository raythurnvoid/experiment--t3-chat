import { defineCommand, type Command, type CommandContext } from "just-bash/browser";
import { internal } from "../convex/_generated/api.js";
import type { ActionCtx } from "../convex/_generated/server.js";
import type { Id } from "../convex/_generated/dataModel.js";
import type { files_nodes_list_subtree_Result, files_nodes_search_paths_Result } from "../convex/files_nodes.ts";
import { Result } from "common/errors-as-values-utils.ts";
import type { files_visible_list_Result } from "../convex/files_visible.ts";
import type { files_type_queries_PageResult } from "../convex/files_type_queries.ts";
import { should_never_happen } from "../shared/shared-utils.ts";
import { files_content_type_index_fields, files_parse_content_type_prefix } from "../shared/files.ts";
import {
	bash_APP_MOUNT_PATH,
	bash_DbFilesPermissionDeniedError,
	bash_clamp_listing_page_limit,
	bash_create_glob_syntax_unsupported_message,
	bash_cursor_id_create,
	bash_cursor_id_resolve,
	bash_get_db_file_byte_size,
	bash_GLOB_METACHARACTER_REGEX,
	bash_HOME,
	bash_is_path_under_current_workspace_path,
	bash_is_path_under_read_only_mounts,
	bash_LISTING_DEFAULT_LIMIT,
	bash_LISTING_MAX_LIMIT,
	bash_normalize_path,
	bash_parse_limit,
	bash_parse_simple_extension_glob,
	bash_external_mounts_fan_out_db_files_path,
	bash_external_mounts_fan_out_paginate,
	bash_plugins_fan_out_db_files_path,
	bash_plugins_fan_out_paginate,
	bash_read_option_value,
	bash_resolve_path,
	bash_shell_arg_quote,
	bash_resolve_db_files_shell_path,
	bash_COMMAND_EXIT_FAILURE,
	bash_COMMAND_EXIT_USAGE,
	bash_NON_NEGATIVE_INTEGER_REGEX,
	type bash_DbFilesRoots,
	type bash_ExternalSourceMount,
} from "./bash-utils.ts";
import { bash_command_build_builtin_delegation_args, bash_delegate_builtin_command } from "./bash-delegate.ts";
import {
	files_pending_overlay_LEVELS_MAX_DEPTH,
	files_pending_overlay_list,
	files_pending_overlay_list_levels,
	files_pending_overlay_search_name,
} from "./files-pending-overlay.ts";
import { files_type_query_page } from "./files-type-query.ts";

const EXTENSION_TOKEN_REGEX = /^[a-z0-9][a-z0-9_-]*$/iu;
const SIMPLE_PATH_WORD_GLOB_REGEX = /^\*+([a-z0-9][a-z0-9_-]*)\*+$/iu;
const SIMPLE_PATH_WORD_PREFIX_EXTENSION_GLOB_REGEX = /^([a-z0-9][a-z0-9_-]*)\*\.[a-z0-9][a-z0-9_-]*$/iu;
const SIMPLE_PATH_WORD_REGEX_GLOB_REGEX = /^\.\*([a-z0-9][a-z0-9_-]*)\.\*$/iu;
const BUILTIN_OPTIONS_WITH_VALUES = new Set([
	"-iname",
	"-ipath",
	"-iregex",
	"-maxdepth",
	"-mindepth",
	"-mmin",
	"-mtime",
	"-name",
	"-newer",
	"-path",
	"-perm",
	"-printf",
	"-regex",
	"-regextype",
	"-size",
	"-type",
]);

const FIND_USAGE =
	"Usage: find [PATH] [--prefix PREFIX] [-maxdepth N] [-mindepth N] [-type f|d] [-name QUERY|-iname QUERY|--extension EXT|--path-query QUERY (/.plugins and /.mounts only)] [-mmin [+-]N] [-mtime [+-]N] [-print [-quit] | -printf FORMAT] [--limit N] [--cursor CURSOR]\n" +
	"-printf formats the current page with %p (path), %s (bytes), %T@ (update time in seconds), %y (f or d), %% and the escapes \\n, \\t, \\\\, \\0. Unknown values print as ?. -print -quit stops at the first match. --content-type cannot be combined with -printf or -quit.\n" +
	"With -mmin or -mtime, results come grouped by restricted folder, newest first in each group. Under a folder you open only by Add people, the first group goes folder by folder; with only +N under part of a restricted folder, it is in path order. Pipe to sort for path order.\n";

/**
 * Clean the extension value used by `find --extension`.
 *
 * `md` and `.md` both become `md`.
 *
 * Bad input returns a `_nay` with the text to print.
 */
function normalize_extension_value(extension: string) {
	const trimmed = extension.trim();

	// Let callers pass `md` or `.md`.
	const extensionWithoutDot = trimmed.startsWith(".") ? trimmed.slice(1) : trimmed;
	if (extensionWithoutDot === "") {
		return Result({ _nay: { message: "find: --extension requires a file extension" } });
	}

	// Keep this to one simple extension token, not a path or glob.
	if (!EXTENSION_TOKEN_REGEX.test(extensionWithoutDot)) {
		return Result({ _nay: { message: "find: --extension supports a simple extension token such as md, ts, or pdf" } });
	}

	// Match extensions without caring about letter case.
	return Result({ _yay: { extension: extensionWithoutDot.toLowerCase() } });
}

/**
 * Read simple "contains this word" glob or regex-shaped mistakes.
 *
 * Accepts forms like `*readme*`, `readme*.md`, and `.*readme.*`.
 *
 * Returns `null` for real globs or regexes.
 */
function parse_simple_path_word_glob(pattern: string) {
	const trimmed = pattern.trim();

	// Treat `*readme*` as the plain path word `readme`.
	const globMatch = trimmed.match(SIMPLE_PATH_WORD_GLOB_REGEX);
	if (globMatch) {
		return globMatch[1].toLowerCase();
	}

	// Treat `readme*.md` as the plain path word `readme`. The command still
	// rejects the glob; this only lets the stderr print the retry hint.
	const prefixExtensionGlobMatch = trimmed.match(SIMPLE_PATH_WORD_PREFIX_EXTENSION_GLOB_REGEX);
	if (prefixExtensionGlobMatch) {
		return prefixExtensionGlobMatch[1].toLowerCase();
	}

	// Treat `.*readme.*` the same way, without accepting full regex syntax.
	const regexMatch = trimmed.match(SIMPLE_PATH_WORD_REGEX_GLOB_REGEX);
	return regexMatch?.[1]?.toLowerCase() ?? null;
}

/**
 * App-file `-name` searches name words and word starts, not globs and not path
 * parts. `-iname` is the same, since text search ignores case. Strip a simple
 * literal extension so `README.md` searches for the name word `readme`
 * instead of mostly matching every Markdown file by `md`.
 */
function normalize_name_path_query(value: string | undefined) {
	if (value == null) {
		return undefined;
	}
	const trimmed = value.trim();
	const lastSlashIndex = trimmed.lastIndexOf("/");
	const lastDotIndex = trimmed.lastIndexOf(".");
	return !bash_GLOB_METACHARACTER_REGEX.test(trimmed) && lastDotIndex > Math.max(lastSlashIndex, 0)
		? trimmed.slice(0, lastDotIndex).toLowerCase()
		: trimmed.toLowerCase();
}

/**
 * Whether every query word starts a word of the name, like app-file name search.
 */
function name_words_match(name: string, query: string) {
	const nameWords = name.toLowerCase().split(/[^\p{L}\p{N}]+/u);
	return query
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean)
		.every((word) => nameWords.some((nameWord) => nameWord.startsWith(word)));
}

/**
 * Build the agent-facing `Try:` line for name word search recovery.
 *
 * This points the model at the `find -name` form when it used a glob or
 * regex-shaped query that the app shell cannot run directly. It never adds
 * `-maxdepth`, because app files refuse `-maxdepth 1 -name`.
 */
function build_name_search_retry_hint(
	absoluteShellPath: string,
	args: { query: string; type?: string; limit: number },
) {
	const parts = ["Try:", "find", bash_shell_arg_quote(absoluteShellPath)];
	if (args.type != null) {
		parts.push("-type", args.type);
	}
	parts.push("-name", bash_shell_arg_quote(args.query), "--limit", String(args.limit));
	return parts.join(" ");
}

function parse_args(args: string[]) {
	let path: string | undefined;
	let prefix: string | undefined;
	let limitValue: string | undefined;
	let cursor: string | null = null;
	let unsupportedDbFilesPredicate: string | null = null;
	let nextPage = false;
	let unsupportedRegexPathQuery: string | undefined;
	let maxDepthValue: string | undefined;
	let minDepthValue: string | undefined;
	let type: string | undefined;
	let name: string | undefined;
	let iname: string | undefined;
	let pathQuery: string | undefined;
	let extension: string | undefined;
	let contentType: string | undefined;
	let format: string | undefined;
	const actions: Array<"-print" | "-printf" | "-quit"> = [];
	const times: Array<{ flag: "-mmin" | "-mtime"; value: string }> = [];

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];

		if (arg === "-mmin" || arg === "-mtime") {
			const value = bash_read_option_value("find", args, index, arg);
			if (value._nay) return value;
			if (!/^[+-]?\d+$/u.test(value._yay.value))
				return Result({ _nay: { message: `find: ${arg} needs a whole number like -60, +60 or 60` } });
			times.push({ flag: arg, value: value._yay.value });
			index++;
			continue;
		}
		if (arg === "--limit") {
			const value = bash_read_option_value("find", args, index, "--limit");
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
			const value = bash_read_option_value("find", args, index, "--cursor");
			if (value._nay) return value;
			cursor = value._yay.value;
			index++;
			continue;
		}
		if (arg.startsWith("--cursor=")) {
			cursor = arg.slice("--cursor=".length);
			continue;
		}
		if (arg === "--prefix") {
			const value = bash_read_option_value("find", args, index, "--prefix");
			if (value._nay) return value;
			prefix = value._yay.value;
			index++;
			continue;
		}
		if (arg.startsWith("--prefix=")) {
			prefix = arg.slice("--prefix=".length);
			continue;
		}
		if (arg === "-maxdepth" || arg === "--maxdepth") {
			const value = bash_read_option_value("find", args, index, arg);
			if (value._nay) return value;
			maxDepthValue = value._yay.value;
			index++;
			continue;
		}
		if (arg === "-mindepth" || arg === "--mindepth") {
			const value = bash_read_option_value("find", args, index, arg);
			if (value._nay) return value;
			minDepthValue = value._yay.value;
			index++;
			continue;
		}
		if (arg === "-print" || arg === "-quit" || arg === "-printf") {
			actions.push(arg);
			if (arg === "-printf") {
				const value = bash_read_option_value("find", args, index, arg);
				if (value._nay) return value;
				format = value._yay.value;
				index++;
			}
			continue;
		}
		if (arg === "-type" || arg === "--type") {
			const value = bash_read_option_value("find", args, index, arg);
			if (value._nay) return value;
			type = value._yay.value;
			index++;
			continue;
		}
		if (arg === "-name" || arg === "--name") {
			const value = bash_read_option_value("find", args, index, arg);
			if (value._nay) return value;
			name = value._yay.value;
			index++;
			continue;
		}
		if (arg === "-iname" || arg === "--iname") {
			const value = bash_read_option_value("find", args, index, arg);
			if (value._nay) return value;
			iname = value._yay.value;
			index++;
			continue;
		}
		if (arg === "--path-query") {
			const value = bash_read_option_value("find", args, index, arg);
			if (value._nay) return value;
			pathQuery = value._yay.value;
			index++;
			continue;
		}
		if (arg.startsWith("--path-query=")) {
			pathQuery = arg.slice("--path-query=".length);
			continue;
		}
		if (arg === "--content-type" || arg.startsWith("--content-type=")) {
			if (contentType !== undefined) return Result({ _nay: { message: "find: use --content-type only once" } });
			if (arg === "--content-type") {
				const value = bash_read_option_value("find", args, index, arg);
				if (value._nay) return value;
				contentType = value._yay.value;
				index++;
			} else contentType = arg.slice("--content-type=".length);
			if (!files_parse_content_type_prefix(contentType))
				return Result({
					_nay: { message: "find: --content-type requires an exact MIME type like image/png or a family like image/" },
				});
			contentType = contentType.trim().toLowerCase();
			continue;
		}
		if (arg === "--extension") {
			const value = bash_read_option_value("find", args, index, arg);
			if (value._nay) return value;
			extension = value._yay.value;
			index++;
			continue;
		}
		if (arg.startsWith("--extension=")) {
			extension = arg.slice("--extension=".length);
			continue;
		}
		if (arg.startsWith("-") || arg === "!" || arg === "(" || arg === ")") {
			if (arg === "--next-page") nextPage = true;
			unsupportedDbFilesPredicate ??= arg;

			if (arg === "-regex" || arg === "-iregex") {
				const simpleRegexPathQuery = args[index + 1] == null ? null : parse_simple_path_word_glob(args[index + 1]);
				if (simpleRegexPathQuery != null) {
					unsupportedRegexPathQuery ??= simpleRegexPathQuery;
				}
			}

			if (BUILTIN_OPTIONS_WITH_VALUES.has(arg)) {
				index++;
			} else if (arg === "-exec" || arg === "-ok") {
				while (index + 1 < args.length && args[index + 1] !== ";" && args[index + 1] !== "+") {
					index++;
				}
				if (index + 1 < args.length) {
					index++;
				}
			}
			continue;
		}
		const simpleExtensionGlob = bash_parse_simple_extension_glob(arg);
		if (simpleExtensionGlob) {
			if (path != null) {
				return Result({ _nay: { message: "find: app file find supports one path only" } });
			}
			if (extension != null) {
				const normalizedExtension = normalize_extension_value(extension);
				if (normalizedExtension._nay) return normalizedExtension;
				if (normalizedExtension._yay.extension !== simpleExtensionGlob.extension) {
					return Result({ _nay: { message: "find: simple extension glob conflicts with --extension" } });
				}
			}
			path = simpleExtensionGlob.path;
			extension = simpleExtensionGlob.extension;
			continue;
		}
		if (path != null) {
			return Result({ _nay: { message: "find: app file find supports one path only" } });
		}
		path = arg;
	}

	if (prefix != null && path != null) {
		return Result({ _nay: { message: "find: --prefix cannot be combined with PATH" } });
	}

	const limit = bash_parse_limit({
		command: "find",
		value: limitValue,
		defaultLimit: bash_LISTING_DEFAULT_LIMIT,
		maxLimit: contentType === undefined ? bash_LISTING_MAX_LIMIT : 50,
	});
	if (limit._nay) {
		return limit;
	}

	let maxDepth: number | null = null;
	if (maxDepthValue != null) {
		if (!bash_NON_NEGATIVE_INTEGER_REGEX.test(maxDepthValue.trim())) {
			return Result({ _nay: { message: "find: -maxdepth must be a non-negative integer" } });
		}
		maxDepth = Number(maxDepthValue);
	}

	let minDepth: number | null = null;
	if (minDepthValue != null) {
		if (!bash_NON_NEGATIVE_INTEGER_REGEX.test(minDepthValue.trim())) {
			return Result({ _nay: { message: "find: -mindepth must be a non-negative integer" } });
		}
		minDepth = Number(minDepthValue);
	}

	if (prefix != null && (maxDepth != null || minDepth != null)) {
		// --prefix uses direct indexed path-boundary scans and does not compute a
		// base node depth. Reject rather than silently mis-filter.
		return Result({
			_nay: {
				message:
					"find: --prefix cannot be combined with -maxdepth/-mindepth because prefix scans do not resolve a starting folder depth.\n" +
					"Depth filters require an existing folder PATH. Retry without --prefix after replacing the prefix with that folder path.",
			},
		});
	}

	if (type != null && type !== "f" && type !== "d") {
		return Result({ _nay: { message: "find: -type supports only f or d for app files" } });
	}

	let normalizedExtension: string | undefined;
	if (extension != null) {
		const normalized = normalize_extension_value(extension);
		if (normalized._nay) return normalized;
		normalizedExtension = normalized._yay.extension;
	}

	// Simple `*.ext` name globs become indexed extension searches.
	const nameGlob = name ?? iname;
	const simpleNameExtension = nameGlob != null ? bash_parse_simple_extension_glob(nameGlob.trim()) : null;
	if (simpleNameExtension) {
		if (simpleNameExtension.path != null) {
			return Result({ _nay: { message: "find: -name/-iname simple extension globs must not include a path" } });
		}
		if (normalizedExtension != null && normalizedExtension !== simpleNameExtension.extension) {
			return Result({ _nay: { message: "find: -name/-iname simple extension glob conflicts with --extension" } });
		}
		normalizedExtension = simpleNameExtension.extension;
		name = undefined;
		iname = undefined;
	}

	// -name and -iname are the same word search. App files and one plugin or mount match name words;
	// the /.plugins and /.mounts roots match path words. Inside one plugin or mount, --path-query and
	// -maxdepth 1 -name scan paths instead; app files refuse both.
	const normalizedNamePathQuery = normalize_name_path_query(name);
	const normalizedInamePathQuery = normalize_name_path_query(iname);
	const pathQueries = [normalizedNamePathQuery, normalizedInamePathQuery, pathQuery].filter(
		(value): value is string => value != null,
	);
	if (pathQueries.length > 1) {
		return Result({ _nay: { message: "find: use only one of -name, -iname, or --path-query" } });
	}

	// Empty search text cannot produce meaningful db word-search results.
	const normalizedPathQuery = pathQueries.at(0)?.trim();
	if (normalizedPathQuery === "") {
		return Result({ _nay: { message: "find: path search requires a non-empty query" } });
	}

	// For app files, -name/-iname are word search aliases, not shell glob filters.
	if (
		(name != null || iname != null) &&
		normalizedPathQuery != null &&
		bash_GLOB_METACHARACTER_REGEX.test(normalizedPathQuery)
	) {
		const simplePathWordGlob = parse_simple_path_word_glob(normalizedPathQuery);
		return Result({
			_nay: {
				message:
					"find: -name/-iname use name search for app files, not glob patterns. Try `find <dir> -type f --extension md --limit 20` for simple extension searches, or use words like `readme`.",
				...(simplePathWordGlob == null
					? {}
					: {
							data: {
								tryPathQuery: {
									query: simplePathWordGlob,
									...(type == null ? {} : { type }),
									...(path == null ? {} : { path }),
									limit: limit._yay.limit,
								},
							},
						}),
			},
		});
	}

	// --path-query also accepts plain word-search text only.
	if (pathQuery != null && normalizedPathQuery != null && bash_GLOB_METACHARACTER_REGEX.test(normalizedPathQuery)) {
		const simplePathWordGlob = parse_simple_path_word_glob(normalizedPathQuery);
		return Result({
			_nay: {
				message:
					"find: --path-query uses path word search for /.plugins and /.mounts, not regex/glob patterns. Use plain tokens like `readme`.",
				...(simplePathWordGlob == null
					? {}
					: {
							data: {
								tryPathQuery: {
									query: simplePathWordGlob,
									...(type == null ? {} : { type }),
									...(path == null ? {} : { path }),
									limit: limit._yay.limit,
								},
							},
						}),
			},
		});
	}

	// Check after glob recovery too, so no normalized predicate is silently ignored.
	if (
		contentType !== undefined &&
		(prefix !== undefined ||
			maxDepth !== null ||
			minDepth !== null ||
			normalizedExtension !== undefined ||
			normalizedPathQuery !== undefined ||
			format !== undefined ||
			actions.includes("-quit") ||
			unsupportedDbFilesPredicate !== null)
	)
		return Result({
			_nay: {
				message:
					"find: --content-type cannot be combined with name, path, extension, prefix, depth, -printf, -quit, or other predicates",
			},
		});

	return Result({
		_yay: {
			path,
			prefix,
			limit: limit._yay.limit,
			limitNote: limit._yay.note,
			cursor,
			unsupportedDbFilesPredicate,
			nextPage,
			unsupportedRegexPathQuery,
			maxDepth,
			minDepth,
			type,
			name: normalizedNamePathQuery == null ? undefined : normalizedPathQuery,
			iname: normalizedInamePathQuery == null ? undefined : normalizedPathQuery,
			pathQuery: pathQuery == null ? undefined : normalizedPathQuery,
			extension: normalizedExtension,
			contentType,
			format,
			actions,
			times,
		} as const,
	});
}

/**
 * The `updatedAt` window of the `-mmin` / `-mtime` tests (both ends included, null is no bound), like
 * GNU find: `-N` is less than N ago and `+N` more than N ago. `-mtime` counts whole days, rounded
 * down, so `+1` needs two days; `-mmin N` alone means N-1 to N minutes ago. Several tests must all
 * match. Null when there is no time test.
 */
function updated_window(times: ReadonlyArray<{ flag: "-mmin" | "-mtime"; value: string }>, now: number) {
	if (times.length === 0) return null;
	let from: number | null = null;
	let to: number | null = null;
	for (const time of times) {
		const unit = time.flag === "-mmin" ? 60_000 : 86_400_000;
		const n = Math.abs(Number(time.value));
		// The ages of `N` alone, in units: from `newest` up to, not including, `oldest`.
		const [newest, oldest] = time.flag === "-mmin" ? [n - 1, n] : [n, n + 1];
		const op = time.value[0];
		const low = op === "+" ? null : now - (op === "-" ? n : oldest) * unit + 1;
		const high = op === "-" ? null : op === "+" ? now - oldest * unit - 1 : now - newest * unit;
		if (low !== null) from = from === null ? low : Math.max(from, low);
		if (high !== null) to = to === null ? high : Math.min(to, high);
	}
	return { from, to };
}

/**
 * Resolve a shell prefix to the absolute shell path the subtree scan starts from.
 *
 * Prefix scans do not require an existing files_nodes doc. The caller classifies the
 * returned shell path to pick the right scope and convert it into a trailing-slash
 * `treePath` prefix via `list_subtree`.
 */
function prefix_to_shell_path(args: { commandCtx: CommandContext; dbFilesRoots: bash_DbFilesRoots; prefix: string }) {
	const { commandCtx, dbFilesRoots, prefix } = args;

	if (bash_GLOB_METACHARACTER_REGEX.test(prefix)) {
		return Result({ _nay: { message: bash_create_glob_syntax_unsupported_message("find", prefix) } });
	}
	if (prefix === "/" || prefix.startsWith("/") || prefix.startsWith("~/")) {
		const shellPath = prefix.startsWith("~/")
			? bash_normalize_path(`${bash_HOME}/${prefix.slice(2)}`)
			: bash_normalize_path(prefix);
		return Result({ _yay: { shellPath } });
	}

	const cwd = bash_normalize_path(commandCtx.cwd);
	if (
		[dbFilesRoots.app, dbFilesRoots.personal].some(
			(root) => root && bash_is_path_under_current_workspace_path(root.currentWorkspacePath, cwd),
		) ||
		bash_is_path_under_read_only_mounts(cwd)
	) {
		return Result({ _yay: { shellPath: bash_resolve_path(commandCtx.cwd, prefix) } });
	}
	return Result({ _yay: { shellPath: bash_normalize_path(prefix) } });
}

/**
 * GNU find prints a folder it cannot open, then this line, and exits 1 at the end.
 */
function denied_lines(denied: readonly string[] | undefined, render: (path: string) => string, stoppedAt?: string) {
	// A one-row quit page may report a denial for opening the folder it just matched.
	return (denied ?? [])
		.filter((path) => path !== stoppedAt)
		.map((path) => `find: '${render(path)}': Permission denied\n`)
		.join("");
}

/**
 * Print the found paths on stdout. Print notes, the `Next page:` command and Permission denied
 * lines on stderr. Then a pipe such as `find ... | wc -l` reads only paths, like real find. The
 * agent still sees the stderr lines, because the shell keeps the stderr of every pipeline stage.
 */
function find_output(args: {
	paths: string[];
	limitNote: string | null;
	notes: readonly string[];
	denied: string;
	formatted?: boolean;
	quit?: boolean;
}) {
	const paths = args.quit ? args.paths.slice(0, 1) : args.paths;
	return {
		stdout: args.formatted ? paths.join("") : paths.length > 0 ? `${paths.join("\n")}\n` : "",
		stderr: `${[args.limitNote ?? [], args.notes]
			.flat()
			.map((note) => `${note}\n`)
			.join("")}${args.denied}`,
		exitCode: args.denied ? bash_COMMAND_EXIT_FAILURE : 0,
	};
}

type FindRow = { path: string; kind: "file" | "folder"; updatedAt: number | null; size: number | null };

function render_row(parts: string[] | undefined, row: FindRow, render: (path: string) => string) {
	const path = render(row.path) + (row.kind === "folder" ? "/" : "");
	if (parts === undefined) return path;
	return parts
		.map((part) => {
			switch (part) {
				case "%p":
					return path;
				case "%s":
					return row.kind === "folder" || row.size === null ? "?" : String(row.size);
				case "%T@":
					return row.updatedAt === null ? "?" : (row.updatedAt / 1000).toFixed(3) + "0000000";
				case "%y":
					return row.kind === "file" ? "f" : "d";
				case "%%":
					return "%";
				case "\\n":
					return "\n";
				case "\\t":
					return "\t";
				case "\\\\":
					return "\\";
				case "\\0":
					return "\0";
				default:
					return part;
			}
		})
		.join("");
}

/**
 * Map `-mindepth/-maxdepth` to the depth shapes of one listing whose root row sits at depth `shift`
 * (0 for an app folder, 1 for a plugin under `/.plugins`, 1 or 2 for a mount under `/.mounts`): the
 * root row only, the root row and its direct children, or the whole subtree. Each shape is one index
 * range; other depths would need a scan, so they are refused with a hint. A folder's `-maxdepth 2` and
 * more with no file filter take the depth walk instead (`files_pending_overlay_list_levels`).
 *
 * `_yay` is null when no row of this listing is at those depths.
 */
function map_find_depth(args: { minDepth: number | null; maxDepth: number | null; shift: number }) {
	const { minDepth, maxDepth, shift } = args;
	if ((maxDepth !== null && maxDepth > shift + 1) || (minDepth !== null && minDepth > shift + 1)) {
		return Result({
			_nay: {
				message:
					`find: -maxdepth/-mindepth here support only the folder itself (-maxdepth ${shift}), ` +
					`its direct children (-maxdepth ${shift + 1}), or the whole subtree (no -maxdepth). ` +
					`-mindepth ${shift + 1} leaves the folder itself out. ` +
					`In a workspace folder, -maxdepth 2 or more also works with no filter or with -type d. ` +
					`For the files a few levels down, use tree -L N <folder>.`,
			},
		});
	}
	if ((maxDepth !== null && maxDepth < shift) || (minDepth ?? 0) > (maxDepth ?? Infinity)) {
		return Result({ _yay: null });
	}
	return Result({
		_yay: {
			...(minDepth === shift + 1 ? { minDepth: 1 } : {}),
			...(maxDepth === null ? {} : { maxDepth: maxDepth - shift }),
		},
	});
}

// The listing pages one path word scan reads before it returns a short page with a cursor.
const PATH_SCAN_MAX_PAGES = 10;

/**
 * One page of the path word scan inside one plugin or mount: the rows of the listing whose path
 * contains `query`, in any case.
 *
 * The pages are read here in the action, not in one query. Convex allows one paginated read per query,
 * nested `ctx.runQuery` calls included, and each listing page runs several. So each page is its own
 * queries.
 */
async function list_path_matches(
	ctx: ActionCtx,
	args: { list: Parameters<typeof files_pending_overlay_list>[1]; query: string },
) {
	const { list } = args;
	const query = args.query.toLowerCase();
	const items: NonNullable<files_visible_list_Result["_yay"]>["items"][number][] = [];
	const denied: string[] = [];
	let cursor = list.cursor;
	for (let page = 0; page < PATH_SCAN_MAX_PAGES; page++) {
		// Ask only for the rows the page still needs, so a page of matches never overfills it.
		const listed = await files_pending_overlay_list(ctx, { ...list, numItems: list.numItems - items.length, cursor });
		if (listed._nay) return listed;
		items.push(...listed._yay.items.filter((item) => item.path.toLowerCase().includes(query)));
		denied.push(...(listed._yay.denied ?? []));
		if (listed._yay.isDone) return Result({ _yay: { items, denied, continueCursor: null, isDone: true } });
		cursor = listed._yay.continueCursor;
		if (items.length >= list.numItems) break;
	}
	return Result({ _yay: { items, denied, continueCursor: cursor, isDone: false } });
}

function build_continuation(args: {
	parsed: NonNullable<ReturnType<typeof parse_args>["_yay"]>;
	target: string | null;
	prefix: string | null;
	cursor: string;
}) {
	const continuationParts = ["Next page:", "find"];
	if (args.prefix != null) {
		continuationParts.push("--prefix", bash_shell_arg_quote(args.prefix));
	} else if (args.target != null) {
		continuationParts.push(bash_shell_arg_quote(args.target));
	}
	// Depth flags are invalid with --prefix (rejected at parse time); never emit them there.
	if (args.prefix == null && args.parsed.maxDepth != null) {
		continuationParts.push("-maxdepth", String(args.parsed.maxDepth));
	}
	if (args.prefix == null && args.parsed.minDepth != null) {
		continuationParts.push("-mindepth", String(args.parsed.minDepth));
	}
	if (args.parsed.type != null) {
		continuationParts.push("-type", args.parsed.type);
	}
	if (args.parsed.name != null) {
		continuationParts.push("-name", bash_shell_arg_quote(args.parsed.name));
	}
	if (args.parsed.iname != null) {
		continuationParts.push("-iname", bash_shell_arg_quote(args.parsed.iname));
	}
	if (args.parsed.pathQuery != null) {
		continuationParts.push("--path-query", bash_shell_arg_quote(args.parsed.pathQuery));
	}
	if (args.parsed.extension != null) {
		continuationParts.push("--extension", bash_shell_arg_quote(args.parsed.extension));
	}
	if (args.parsed.contentType !== undefined) {
		continuationParts.push("--content-type", bash_shell_arg_quote(args.parsed.contentType));
	}
	for (const time of args.parsed.times) continuationParts.push(time.flag, time.value);
	if (args.parsed.format !== undefined) continuationParts.push("-printf", bash_shell_arg_quote(args.parsed.format));
	if (args.parsed.actions.includes("-quit")) continuationParts.push("-print", "-quit");
	continuationParts.push("--limit", String(args.parsed.limit), "--cursor", bash_shell_arg_quote(args.cursor));
	return continuationParts.join(" ");
}

/**
 * Shared by the command and the plain background-command checkpoint.
 */
export async function bash_find_type_prepare(args: {
	ctx: ActionCtx;
	dbFilesRoots: bash_DbFilesRoots;
	argv: string[];
	cwd: string;
}) {
	if (!args.argv.some((arg) => arg === "--content-type" || arg.startsWith("--content-type="))) return null;
	const parsed = parse_args(args.argv);
	const failure = (message: string) => ({
		result: { stdout: "", stderr: `${message}\n`, exitCode: bash_COMMAND_EXIT_USAGE },
	});
	if (parsed._nay) return failure(parsed._nay.message);
	const options = parsed._yay;
	if (options.contentType === undefined) return null;
	// With a time test the time read drives the listing, and the type is checked after it.
	if (options.times.length > 0) return null;
	const shellPath = bash_resolve_path(args.cwd, options.path ?? args.cwd);
	const pathResolution = bash_resolve_db_files_shell_path(shellPath, args.dbFilesRoots);
	if (pathResolution.dbFilesPath === null || pathResolution.kind === "outside_db_files")
		return failure(
			"find: --content-type needs one workspace, plugin, or mount folder. It is not supported on /tmp or a root spanning several mounts.",
		);
	if (options.path && bash_GLOB_METACHARACTER_REGEX.test(options.path))
		return failure(bash_create_glob_syntax_unsupported_message("find", options.path));
	let cursor: string | null = null;
	if (options.cursor !== null) {
		const stored = await bash_cursor_id_resolve(args.ctx, options.cursor);
		if (stored._nay) return failure(stored._nay.message);
		cursor = stored._yay;
	}
	return {
		prepared: {
			request: {
				organizationId: pathResolution.ctxData.organizationId,
				workspaceId: pathResolution.ctxData.workspaceId,
				userId: pathResolution.ctxData.userId,
				agentSource: pathResolution.ctxData.agentSource ?? args.dbFilesRoots.app.fs.ctxData.agentSource,
				pluginReviewRoot: pathResolution.ctxData.pluginReviewRoot,
				overlay: pathResolution.fs.overlayUserId !== undefined,
				rootPath: pathResolution.dbFilesPath,
				contentType: options.contentType,
				directoriesOnly: options.type === "d",
				limit: options.limit,
			},
			cursor,
			shellPrefix: shellPath,
			dbPrefix: pathResolution.dbFilesPath,
		},
	};
}

export async function bash_find_type_render(args: {
	ctx: ActionCtx;
	userId: Id<"users">;
	result: files_type_queries_PageResult;
	shellPrefix: string;
	dbPrefix: string;
	contentType: string;
	directoriesOnly: boolean;
	limit: number;
	/**
	 * The typed `find` argv. A background render runs later from the stored argv, so it prints the same
	 * over-max note as the first answer.
	 */
	argv: string[];
}) {
	if (args.result._nay)
		return {
			stdout: "",
			stderr:
				args.result._nay.name === "permission_denied"
					? `find: '${args.shellPrefix}': Permission denied\n`
					: `find: ${args.result._nay.message}\n`,
			exitCode: bash_COMMAND_EXIT_FAILURE,
		};
	const limitNote = parse_args(args.argv)._yay?.limitNote ?? null;
	const page = args.result._yay;
	const next = async () => {
		const cursor = await bash_cursor_id_create(
			args.ctx,
			args.userId,
			JSON.stringify({ queryId: page.queryId, step: page.step }),
		);
		return `find ${bash_shell_arg_quote(args.shellPrefix)} --content-type ${bash_shell_arg_quote(args.contentType)}${args.directoriesOnly ? " -type d" : ""} --limit ${args.limit} --cursor ${bash_shell_arg_quote(cursor)}`;
	};
	if (page.state !== "page")
		return {
			stdout: "",
			stderr: `${limitNote ? `${limitNote}\n` : ""}find: file search is preparing. Check and continue with:\n${await next()}\n`,
			exitCode: 3,
		};
	const paths = page.items.map(
		(item) =>
			args.shellPrefix.replace(/\/$/u, "") +
			(args.dbPrefix === "/" ? item.path : item.path.slice(args.dbPrefix.length)),
	);
	const notes: string[] = [];
	if (!page.isDone)
		notes.push(
			...(paths.length === 0 ? ["No matches in this page; search continues."] : []),
			`Next page: ${await next()}`,
		);
	else if (paths.length === 0) notes.push("0 matches.");
	const denied = denied_lines(
		page.denied,
		(path) => args.shellPrefix.replace(/\/$/u, "") + (args.dbPrefix === "/" ? path : path.slice(args.dbPrefix.length)),
	);
	return find_output({ paths, limitNote, notes, denied });
}

// The explicit `Command` return type breaks a type-inference cycle: the handler's inferred
// type would otherwise flow through internal.* into the bash action and back into this command.
export function bash_find_command_create(ctx: ActionCtx, dbFilesRoots: bash_DbFilesRoots): Command {
	return defineCommand("find", async (args, commandCtx) => {
		const typed = await bash_find_type_prepare({ ctx, dbFilesRoots, argv: args, cwd: commandCtx.cwd });
		if (typed) {
			if ("result" in typed) return typed.result;
			const { request, cursor, shellPrefix, dbPrefix } = typed.prepared;
			return await bash_find_type_render({
				ctx,
				userId: request.userId,
				result: await files_type_query_page(ctx, request, cursor),
				shellPrefix,
				dbPrefix,
				contentType: request.contentType,
				directoriesOnly: request.directoriesOnly,
				limit: request.limit,
				argv: args,
			});
		}
		const parsed = parse_args(args);
		// Parse failures return usage text before any app-file or built-in command routing.
		if (parsed._nay) {
			const errorData = parsed._nay.data as
				| { tryPathQuery?: { path?: string; query: string; type?: string; limit: number } }
				| undefined;
			const tryPathQuery = errorData?.tryPathQuery ?? null;
			const tryLine =
				tryPathQuery == null
					? ""
					: `${build_name_search_retry_hint(
							bash_resolve_path(commandCtx.cwd, tryPathQuery.path ?? "."),
							tryPathQuery,
						)}\n`;
			return {
				stdout: "",
				stderr: `${parsed._nay.message}\n` + tryLine + FIND_USAGE,
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}
		// AI agents commonly hallucinate `--next-page`; reject it after parse
		// validation so malformed real options still report their normal errors.
		if (parsed._yay.nextPage) {
			return {
				stdout: "",
				stderr:
					"find: --next-page is not supported\n" +
					"Copy the exact `Next page: find ... --limit N --cursor ...` command from the previous find output.\n" +
					FIND_USAGE,
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}
		const pathQuery = parsed._yay.name ?? parsed._yay.iname ?? parsed._yay.pathQuery;

		let cursor: string | null = null;

		const absoluteShellPath = bash_resolve_path(commandCtx.cwd, parsed._yay.path ?? commandCtx.cwd);

		// Classify the search root: workspace / mount db-files path, a synthetic fan-out root
		// (`/.mounts`, `/.plugins`), or an external (non-app) path.
		const pathResolution = bash_resolve_db_files_shell_path(absoluteShellPath, dbFilesRoots);

		const target = {
			inputPath: parsed._yay.path,
			absoluteShellPath,
			pathResolution,
			dbFilesPath: pathResolution.dbFilesPath,
			builtinOperand: parsed._yay.path ?? ".",
		};

		// Keep native find actions on scratch paths.
		if (parsed._yay.prefix == null && pathResolution.kind === "outside_db_files") {
			return await bash_delegate_builtin_command({
				command: "find",
				args: bash_command_build_builtin_delegation_args(args, [target.builtinOperand], {
					optionsWithValues: BUILTIN_OPTIONS_WITH_VALUES,
					pathsPosition: "beforeOptions",
				}),
				commandCtx,
			});
		}

		const findArgs = parsed._yay;
		const { actions, format } = findArgs;
		const quit = actions.includes("-quit");
		const parts = format === undefined ? undefined : (format.match(/%T@|%[\s\S]?|\\[\s\S]?|[^%\\]+/gu) ?? []);
		const unsupportedPart = parts?.find((part) => /^[%\\]/u.test(part) && !/^(?:%[psy%]|%T@|\\[nt\\0])$/u.test(part));
		const actionError =
			quit && actions.join(" ") !== "-print -quit"
				? "find: use -print -quit to print the first match"
				: format !== undefined && actions.length !== 1
					? "find: use -printf once and without other output actions"
					: unsupportedPart === undefined
						? null
						: "find: -printf: unsupported format part " + bash_shell_arg_quote(unsupportedPart);
		if (actionError !== null) {
			return { stdout: "", stderr: actionError + "\n" + FIND_USAGE, exitCode: bash_COMMAND_EXIT_USAGE };
		}
		// With one row, denials for other paths belong before the match.
		const pageSize = quit ? 1 : bash_clamp_listing_page_limit(parsed._yay.limit);
		const outputOptions = { limitNote: parsed._yay.limitNote, formatted: parts !== undefined, quit };

		async function page_notes(
			page: { isDone: boolean; continueCursor: string | null },
			matches: number,
			options: { prefix?: string; now?: number; notes?: readonly string[] } = {},
		) {
			const notes = options.notes ?? [];
			if (page.isDone || page.continueCursor == null || (quit && matches > 0)) {
				return matches === 0 ? ["0 matches.", ...notes] : notes;
			}
			const cursor =
				options.now === undefined
					? page.continueCursor
					: JSON.stringify({ now: options.now, cursor: page.continueCursor });
			const next = build_continuation({
				parsed: findArgs,
				target: target.absoluteShellPath,
				prefix: options.prefix ?? null,
				cursor: await bash_cursor_id_create(ctx, dbFilesRoots.app.fs.ctxData.userId, cursor),
			});
			return matches === 0 ? [...notes, "Nothing here yet. Search is not finished.", next] : [...notes, next];
		}

		// The `/.plugins` root spans one indexed tree per installed plugin. Fan out one
		// indexed query per plugin, in name order, under a composite cursor.
		if (parsed._yay.prefix == null && pathResolution.kind === "plugins_root") {
			if (dbFilesRoots.plugins.mounts.size === 0) {
				return {
					stdout: "",
					stderr: `find: ${target.absoluteShellPath}: No such file or directory\n`,
					exitCode: bash_COMMAND_EXIT_FAILURE,
				};
			}

			if (parsed._yay.unsupportedDbFilesPredicate != null) {
				return {
					stdout: "",
					stderr:
						`find: unsupported predicate ${parsed._yay.unsupportedDbFilesPredicate} for db-files paths under ${bash_APP_MOUNT_PATH} or /.mounts\n` +
						"GNU find extensions like -newer, -exec, -ok, and -delete are not available there; omit them and use -name QUERY, --path-query QUERY, -type f|d, -maxdepth N, or -mindepth N instead.\n" +
						FIND_USAGE,
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}

			// -mmin and -mtime read the files of one plugin, not the list of plugins.
			if (parsed._yay.times.length > 0)
				return {
					stdout: "",
					stderr: "find: -mmin and -mtime need one plugin here: find /.plugins/<pluginName> -mmin -60\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};

			// Path word search at the root supports the full fan-out subtree only; depth
			// filters need a single plugin's folder anchor.
			if (pathQuery != null && (parsed._yay.maxDepth != null || parsed._yay.minDepth != null)) {
				return {
					stdout: "",
					stderr:
						"find: path word search at /.plugins does not support -maxdepth/-mindepth; scope to one plugin: find /.plugins/<pluginName> --path-query QUERY\n" +
						"Run 'ls /.plugins' to list the installed plugins.\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}

			if (pathQuery != null && parsed._yay.extension != null) {
				return {
					stdout: "",
					stderr: "find: path word search cannot be combined with --extension for app files.\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}

			// Extensions only match files. Synthetic roots have no stored node at depth zero.
			if ((parsed._yay.extension != null && parsed._yay.type === "d") || parsed._yay.maxDepth === 0) {
				return {
					stdout: "",
					stderr: "0 matches.\n",
					exitCode: 0,
				};
			}

			let pluginsCursor: string | null = null;
			if (parsed._yay.cursor != null) {
				const resolvedCursor = await bash_cursor_id_resolve(ctx, parsed._yay.cursor);
				if (resolvedCursor._nay) {
					return {
						stdout: "",
						stderr: `${resolvedCursor._nay.message}\n`,
						exitCode: bash_COMMAND_EXIT_FAILURE,
					};
				}
				pluginsCursor = resolvedCursor._yay;
			}

			// Depth predicates are relative to `/.plugins`; each plugin's version root renders
			// as the depth-1 entry `/.plugins/<pluginName>/`, so per-plugin depths shift by 1.
			const perPluginDepth = map_find_depth({
				minDepth: parsed._yay.minDepth,
				maxDepth: parsed._yay.maxDepth,
				shift: 1,
			});
			if (perPluginDepth._nay) {
				return {
					stdout: "",
					stderr: `${perPluginDepth._nay.message}\n${FIND_USAGE}`,
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}
			if (perPluginDepth._yay === null) {
				return { stdout: "", stderr: "0 matches.\n", exitCode: 0 };
			}
			const depth = perPluginDepth._yay;

			const fanOut = await bash_plugins_fan_out_paginate({
				command: "find",
				plugins: dbFilesRoots.plugins,
				cursor: pluginsCursor,
				limit: pageSize,
				runPage: async (pageArgs) => {
					if (pathQuery != null) {
						const pageResult = (await ctx.runQuery(internal.files_nodes.search_paths, {
							organizationId: pageArgs.mount.fs.ctxData.organizationId,
							workspaceId: pageArgs.mount.fs.ctxData.workspaceId,
							visibilityUserId: pageArgs.mount.fs.ctxData.userId,
							subject: { kind: "user", userId: pageArgs.mount.fs.ctxData.userId, plugin: null },
							pathQuery,
							numItems: pageArgs.numItems,
							cursor: pageArgs.innerCursor,
							...(parsed._yay.type === "f"
								? { kind: "file" as const }
								: parsed._yay.type === "d"
									? { kind: "folder" as const }
									: {}),
							pathPrefix: pageArgs.mount.fs.dbFilesRootPath,
						})) as files_nodes_search_paths_Result;
						return {
							items: pageResult.items.map((item) => ({
								path: bash_plugins_fan_out_db_files_path(pageArgs.mount, item.path),
								kind: item.kind,
								updatedAt: item.updatedAt,
								size: item.contentByteSize,
							})),
							continueCursor: pageResult.continueCursor,
							isDone: pageResult.isDone,
						};
					}

					const pageResult = (await ctx.runQuery(internal.files_nodes.list_subtree, {
						organizationId: pageArgs.mount.fs.ctxData.organizationId,
						workspaceId: pageArgs.mount.fs.ctxData.workspaceId,
						visibilityUserId: pageArgs.mount.fs.ctxData.userId,
						subject: { kind: "user", userId: pageArgs.mount.fs.ctxData.userId, plugin: null },
						folderPath: pageArgs.mount.fs.dbFilesRootPath,
						numItems: pageArgs.numItems,
						cursor: pageArgs.innerCursor,
						...(parsed._yay.extension != null
							? { kind: "file" as const, lowercaseExtension: parsed._yay.extension }
							: parsed._yay.type === "f"
								? { kind: "file" as const }
								: parsed._yay.type === "d"
									? { kind: "folder" as const }
									: {}),
						...depth,
					})) as files_nodes_list_subtree_Result;
					return {
						items: pageResult.page.map((item) => ({
							path: bash_plugins_fan_out_db_files_path(pageArgs.mount, item.path),
							kind: item.kind,
							updatedAt: item.updatedAt,
							size: item.contentByteSize,
						})),
						continueCursor: pageResult.continueCursor,
						isDone: pageResult.isDone,
					};
				},
			});

			if (fanOut._nay) {
				return {
					stdout: "",
					stderr: `${fanOut._nay.message}\n`,
					exitCode: bash_COMMAND_EXIT_FAILURE,
				};
			}

			const paths = fanOut._yay.items.map((item) => render_row(parts, item, pathResolution.renderShellPath));
			const notes = await page_notes(fanOut._yay, paths.length);
			return find_output({ ...outputOptions, paths, notes, denied: "" });
		}

		// Root and group listings share a cursor over their pinned leaves.
		if (
			parsed._yay.prefix == null &&
			(pathResolution.kind === "external_mounts_root" || pathResolution.kind === "external_mount_group")
		) {
			if (dbFilesRoots.externalMounts.mounts.size === 0) {
				return {
					stdout: "",
					stderr: `find: ${target.absoluteShellPath}: No such file or directory\n`,
					exitCode: bash_COMMAND_EXIT_FAILURE,
				};
			}
			if (parsed._yay.unsupportedDbFilesPredicate != null) {
				return {
					stdout: "",
					stderr:
						`find: unsupported predicate ${parsed._yay.unsupportedDbFilesPredicate} for db-files paths under ${bash_APP_MOUNT_PATH} or /.mounts\n` +
						"GNU find extensions like -newer, -exec, -ok, and -delete are not available there; omit them and use -name QUERY, --path-query QUERY, -type f|d, -maxdepth N, or -mindepth N instead.\n" +
						FIND_USAGE,
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}
			// -mmin and -mtime read the files of one mount, not the list of mounts.
			if (parsed._yay.times.length > 0)
				return {
					stdout: "",
					stderr: "find: -mmin and -mtime need one mount here: find /.mounts/<name> -mmin -60\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			// Path word search at the root supports the full fan-out subtree only; depth
			// filters need a single mount's folder anchor.
			if (pathQuery != null && (parsed._yay.maxDepth != null || parsed._yay.minDepth != null)) {
				return {
					stdout: "",
					stderr:
						"find: path word search at /.mounts does not support -maxdepth/-mindepth; scope to one mount: find /.mounts/<name> --path-query QUERY\n" +
						"Run 'ls /.mounts' to list the available mounts.\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}
			if (pathQuery != null && parsed._yay.extension != null) {
				return {
					stdout: "",
					stderr: "find: path word search cannot be combined with --extension for app files.\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}
			// Extensions only match files. Synthetic roots have no stored node at depth zero.
			if ((parsed._yay.extension != null && parsed._yay.type === "d") || parsed._yay.maxDepth === 0) {
				return {
					stdout: "",
					stderr: "0 matches.\n",
					exitCode: 0,
				};
			}

			// A mount's root row is at depth 1 in a group or for a mount with no group, else at depth 2.
			const mount_depth = (mount: bash_ExternalSourceMount) =>
				map_find_depth({
					minDepth: parsed._yay.minDepth,
					maxDepth: parsed._yay.maxDepth,
					shift: pathResolution.kind === "external_mount_group" || mount.mountName == null ? 1 : 2,
				});
			const refusedDepth = [...dbFilesRoots.externalMounts.mounts.values()]
				.map(mount_depth)
				.find((depth) => depth._nay);
			if (refusedDepth?._nay) {
				return {
					stdout: "",
					stderr: `${refusedDepth._nay.message}\n${FIND_USAGE}`,
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}

			let mountsCursor: string | null = null;
			if (parsed._yay.cursor != null) {
				const resolvedCursor = await bash_cursor_id_resolve(ctx, parsed._yay.cursor);
				if (resolvedCursor._nay) {
					return {
						stdout: "",
						stderr: `${resolvedCursor._nay.message}\n`,
						exitCode: bash_COMMAND_EXIT_FAILURE,
					};
				}
				mountsCursor = resolvedCursor._yay;
			}

			const fanOut = await bash_external_mounts_fan_out_paginate<FindRow>({
				command: "find",
				externalMounts: dbFilesRoots.externalMounts,
				basePath: pathResolution.basePath,
				groupItems: (mountName) =>
					parsed._yay.type !== "f" &&
					parsed._yay.extension == null &&
					(parsed._yay.minDepth == null || parsed._yay.minDepth <= 1) &&
					(parsed._yay.maxDepth == null || parsed._yay.maxDepth >= 1) &&
					(pathQuery == null || mountName.toLowerCase().includes(pathQuery.toLowerCase()))
						? [{ path: `/${mountName}`, kind: "folder", updatedAt: null, size: null }]
						: [],
				cursor: mountsCursor,
				limit: pageSize,
				runPage: async (pageArgs) => {
					const depth = mount_depth(pageArgs.mount)._yay;
					if (!depth) return { items: [], continueCursor: "", isDone: true };
					if (pathQuery != null) {
						const pageResult = (await ctx.runQuery(internal.files_nodes.search_paths, {
							agentSource: pageArgs.mount.fs.ctxData.agentSource,
							organizationId: pageArgs.mount.fs.ctxData.organizationId,
							workspaceId: pageArgs.mount.fs.ctxData.workspaceId,
							visibilityUserId: pageArgs.mount.fs.ctxData.userId,
							subject: { kind: "user", userId: pageArgs.mount.fs.ctxData.userId, plugin: null },
							pathQuery,
							numItems: pageArgs.numItems,
							cursor: pageArgs.innerCursor,
							...(parsed._yay.type === "f"
								? { kind: "file" as const }
								: parsed._yay.type === "d"
									? { kind: "folder" as const }
									: {}),
							pathPrefix: pageArgs.mount.fs.dbFilesRootPath,
						})) as files_nodes_search_paths_Result;
						return {
							items: pageResult.items.map((item) => ({
								path: bash_external_mounts_fan_out_db_files_path({
									mount: pageArgs.mount,
									storedPath: item.path,
									basePath: pathResolution.basePath,
								}),
								kind: item.kind,
								updatedAt: item.updatedAt,
								size: item.contentByteSize,
							})),
							continueCursor: pageResult.continueCursor,
							isDone: pageResult.isDone,
						};
					}

					const pageResult = (await ctx.runQuery(internal.files_nodes.list_subtree, {
						agentSource: pageArgs.mount.fs.ctxData.agentSource,
						organizationId: pageArgs.mount.fs.ctxData.organizationId,
						workspaceId: pageArgs.mount.fs.ctxData.workspaceId,
						visibilityUserId: pageArgs.mount.fs.ctxData.userId,
						subject: { kind: "user", userId: pageArgs.mount.fs.ctxData.userId, plugin: null },
						folderPath: pageArgs.mount.fs.dbFilesRootPath,
						numItems: pageArgs.numItems,
						cursor: pageArgs.innerCursor,
						...(parsed._yay.extension != null
							? { kind: "file" as const, lowercaseExtension: parsed._yay.extension }
							: parsed._yay.type === "f"
								? { kind: "file" as const }
								: parsed._yay.type === "d"
									? { kind: "folder" as const }
									: {}),
						...depth,
					})) as files_nodes_list_subtree_Result;
					return {
						items: pageResult.page.map((item) => ({
							path: bash_external_mounts_fan_out_db_files_path({
								mount: pageArgs.mount,
								storedPath: item.path,
								basePath: pathResolution.basePath,
							}),
							kind: item.kind,
							updatedAt: item.updatedAt,
							size: item.contentByteSize,
						})),
						continueCursor: pageResult.continueCursor,
						isDone: pageResult.isDone,
					};
				},
			});

			if (fanOut._nay) {
				return {
					stdout: "",
					stderr: `${fanOut._nay.message}\n`,
					exitCode: bash_COMMAND_EXIT_FAILURE,
				};
			}

			const paths = fanOut._yay.items.map((item) => render_row(parts, item, pathResolution.renderShellPath));
			const notes = await page_notes(fanOut._yay, paths.length);
			return find_output({ ...outputOptions, paths, notes, denied: "" });
		}

		// App files only support predicates that can be implemented with indexed db queries.
		if (parsed._yay.unsupportedDbFilesPredicate != null) {
			const regexPredicateHint =
				parsed._yay.unsupportedDbFilesPredicate === "-regex" ||
				parsed._yay.unsupportedDbFilesPredicate === "-iregex" ||
				parsed._yay.unsupportedDbFilesPredicate === "-regextype"
					? "Regex path predicates are not available for app files; use -name with plain name words such as `readme`.\n"
					: "";

			const regexPathQueryRetry =
				parsed._yay.unsupportedRegexPathQuery == null || parsed._yay.prefix != null
					? ""
					: `${build_name_search_retry_hint(target.absoluteShellPath, {
							query: parsed._yay.unsupportedRegexPathQuery,
							...(parsed._yay.type == null ? {} : { type: parsed._yay.type }),
							limit: parsed._yay.limit,
						})}\n`;

			return {
				stdout: "",
				stderr:
					`find: unsupported predicate ${parsed._yay.unsupportedDbFilesPredicate} for db-files paths under ${bash_APP_MOUNT_PATH} or /.mounts\n` +
					regexPredicateHint +
					regexPathQueryRetry +
					// App files refuse --path-query, so only plugins and mounts suggest it.
					`GNU find extensions like -newer, -exec, -ok, and -delete are not available there; omit them and use -name QUERY, ${pathResolution.kind === "app" ? "" : "--path-query QUERY, "}-type f|d, -maxdepth N, or -mindepth N instead.\n` +
					FIND_USAGE,
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}
		// Cursor ids are opaque handles stored outside the command output; resolve them before querying.
		if (parsed._yay.cursor != null) {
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

		// Prefix search scans treePath descendants and does not require an existing folder.
		if (parsed._yay.prefix != null) {
			if (parsed._yay.times.length > 0)
				return {
					stdout: "",
					stderr: "find: --prefix cannot be combined with -mmin or -mtime; use find <folder> -mmin -60\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			// Prefix mode is only for broad path-boundary scans.
			if (parsed._yay.extension != null) {
				return {
					stdout: "",
					stderr:
						"find: --prefix cannot be combined with --extension for app files.\n" +
						"Try: find <folder> -type f --extension " +
						bash_shell_arg_quote(parsed._yay.extension) +
						" --limit " +
						String(parsed._yay.limit) +
						"\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}

			// Prefix scans and name search use different query shapes.
			if (pathQuery != null) {
				return {
					stdout: "",
					stderr:
						"find: --prefix cannot be combined with name search for app files.\n" +
						"Use `find --prefix PREFIX` for indexed descendant path discovery, or `find <folder> -name QUERY` for app-file name search.\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}

			// Resolve the prefix to a shell path, then classify it to pick the right scope and renderer.
			const prefixResult = prefix_to_shell_path({ commandCtx, dbFilesRoots, prefix: parsed._yay.prefix });
			if (prefixResult._nay) {
				return {
					stdout: "",
					stderr: prefixResult._nay.message,
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}

			// Targets scan from their db-files path. External prefixes keep the prior raw-path
			// behavior on the workspace FS.
			const prefixResolution = bash_resolve_db_files_shell_path(prefixResult._yay.shellPath, dbFilesRoots);
			// The `/.plugins` root has no single stored tree to prefix-scan; scope to one plugin.
			if (prefixResolution.kind === "plugins_root") {
				return {
					stdout: "",
					stderr:
						"find: --prefix cannot scan the /.plugins root; scope to one plugin: find --prefix /.plugins/<pluginName>/<path>\n" +
						"Run 'ls /.plugins' to list the installed plugins.\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}
			// The `/.mounts` root has no single stored tree to prefix-scan either; scope to one mount.
			if (prefixResolution.kind === "external_mounts_root" || prefixResolution.kind === "external_mount_group") {
				return {
					stdout: "",
					stderr:
						"find: --prefix cannot scan the /.mounts root; scope to one mount: find --prefix /.mounts/<name>/<path>\n" +
						"Run 'ls /.mounts' to list the available mounts.\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}
			const prefixFolderPath = prefixResolution.dbFilesPath ?? prefixResult._yay.shellPath;

			const result = await files_pending_overlay_list(ctx, {
				agentSource: prefixResolution.ctxData.agentSource,
				organizationId: prefixResolution.ctxData.organizationId,
				workspaceId: prefixResolution.ctxData.workspaceId,
				visibilityUserId: prefixResolution.ctxData.userId,
				subject: { kind: "user", userId: prefixResolution.ctxData.userId, plugin: null },
				folderPath: prefixFolderPath,
				mode: "subtree",
				order: "asc",
				overlayUserId: prefixResolution.fs.overlayUserId,
				numItems: pageSize,
				cursor,
				...(parsed._yay.type === "f"
					? { kind: "file" as const }
					: parsed._yay.type === "d"
						? { kind: "folder" as const }
						: {}),
			});

			if (result._nay)
				return { stdout: "", stderr: `find: ${result._nay.message}\n`, exitCode: bash_COMMAND_EXIT_FAILURE };
			const paths = result._yay.items.map((item) => render_row(parts, item, prefixResolution.renderShellPath));
			const notes = await page_notes(result._yay, paths.length, {
				prefix: prefixResolution.renderShellPath(prefixFolderPath),
			});

			const denied = denied_lines(
				result._yay.denied,
				prefixResolution.renderShellPath,
				quit ? result._yay.items[0]?.path : undefined,
			);
			return find_output({ ...outputOptions, paths, notes, denied });
		}

		// App-file find does not expand shell globs; path search flags handle search.
		if (target.inputPath != null && bash_GLOB_METACHARACTER_REGEX.test(target.inputPath)) {
			return {
				stdout: "",
				stderr: bash_create_glob_syntax_unsupported_message("find", target.inputPath),
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}

		// Non-prefix app-file execution should only reach this point after target path resolution succeeded.
		if (target.dbFilesPath == null) {
			throw should_never_happen("find: app file path missing after built-in and prefix branches", {
				absoluteShellPath: target.absoluteShellPath,
				prefix: parsed._yay.prefix,
			});
		}

		// A locked root shows like GNU find shows it: a locked file prints, a locked folder says
		// "Permission denied" when the listing below opens it.
		let entry;
		try {
			entry =
				target.dbFilesPath === "/" ? null : await pathResolution.fs.getEntry(target.dbFilesPath, { allowLocked: true });
		} catch (error) {
			if (!(error instanceof bash_DbFilesPermissionDeniedError)) throw error;
			return {
				stdout: "",
				stderr: `find: '${target.absoluteShellPath}': Permission denied\n`,
				exitCode: bash_COMMAND_EXIT_FAILURE,
			};
		}

		if (target.dbFilesPath !== "/" && !entry) {
			return {
				stdout: "",
				stderr: `find: ${target.absoluteShellPath}: No such file or directory\nIf you intended a path-prefix subtree search, run:\n  find --prefix ${bash_shell_arg_quote(target.absoluteShellPath)} --limit ${parsed._yay.limit}\n`,
				exitCode: bash_COMMAND_EXIT_FAILURE,
			};
		}

		// A time test drives the read; `-type`, `--extension`, `-name` and `--content-type` are checked on
		// each row after it. The window stays the same on every page, so the cursor keeps its `now`.
		const times = parsed._yay.times;
		let now = Date.now();
		if (times.length > 0 && (parsed._yay.maxDepth !== null || parsed._yay.pathQuery !== undefined))
			return {
				stdout: "",
				stderr:
					"find: -mmin and -mtime read the whole subtree; omit -maxdepth and --path-query. For one folder by time, use ls -t <folder>\n",
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		if (times.length > 0 && cursor !== null) {
			let stored: { now?: unknown; cursor?: unknown } = {};
			try {
				stored = JSON.parse(cursor) ?? {};
			} catch {}
			if (typeof stored.now !== "number" || typeof stored.cursor !== "string")
				return {
					stdout: "",
					stderr:
						"find: cursor does not match this listing; rerun the original command to get a fresh Next page cursor.\n",
					exitCode: bash_COMMAND_EXIT_FAILURE,
				};
			now = stored.now;
			cursor = stored.cursor;
		}
		const window = updated_window(times, now);
		const in_window = (updatedAt: number) =>
			!window || ((window.from === null || updatedAt >= window.from) && (window.to === null || updatedAt <= window.to));
		// Tests that cannot all match, like -mmin -10 -mmin +20, match nothing: read nothing.
		if (window && window.from !== null && window.to !== null && window.from > window.to)
			return { stdout: "", stderr: "0 matches.\n", exitCode: 0 };
		// With only `+N` the walk reads the whole folder, so a name or type check after it would be a scan.
		if (window?.from === null && (pathQuery !== undefined || parsed._yay.contentType !== undefined))
			return {
				stdout: "",
				stderr: "find: -name and --content-type need a time test like -mmin -60 or -mmin 60, not only +N\n",
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		const typePrefix =
			parsed._yay.contentType === undefined ? null : files_parse_content_type_prefix(parsed._yay.contentType);

		// Inside one plugin or mount, `--path-query` and `-maxdepth 1 -name` keep the path word scan: those
		// trees are small and have no drafts.
		const pathScan =
			pathQuery != null &&
			pathResolution.kind !== "app" &&
			(parsed._yay.pathQuery != null || parsed._yay.maxDepth === 1);
		if (pathQuery != null) {
			// App files search names only, so a path search would need a scan.
			if (parsed._yay.pathQuery != null && !pathScan)
				return {
					stdout: "",
					stderr: "find: --path-query is not supported for app files; use find <folder> -name QUERY\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};

			const retryHint = build_name_search_retry_hint(target.absoluteShellPath, {
				query: pathQuery,
				...(parsed._yay.type == null ? {} : { type: parsed._yay.type }),
				limit: parsed._yay.limit,
			});

			if (parsed._yay.extension != null)
				return {
					stdout: "",
					stderr: `find: name search cannot be combined with --extension for app files.\n${retryHint}\nFor extension-only search, use: find ${bash_shell_arg_quote(target.absoluteShellPath)} -type f --extension ${bash_shell_arg_quote(parsed._yay.extension)} --limit ${parsed._yay.limit}\n`,
					exitCode: bash_COMMAND_EXIT_USAGE,
				};

			if (entry?.kind === "file")
				return {
					stdout: "",
					stderr: "find: name search can target the workspace root or a folder.\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};

			// The name search index has no parent filter, so direct children would need a check per row.
			if (parsed._yay.maxDepth === 1 && !pathScan)
				return {
					stdout: "",
					stderr:
						"find: -maxdepth 1 -name is not supported for app files; use find <folder> -name QUERY for the whole folder, or ls <folder>\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};

			if (parsed._yay.maxDepth != null && parsed._yay.maxDepth !== 1)
				return {
					stdout: "",
					stderr: `find: name search reads the whole folder; omit -maxdepth.\n${retryHint}\n`,
					exitCode: bash_COMMAND_EXIT_USAGE,
				};

			if (parsed._yay.minDepth != null && parsed._yay.minDepth !== 1)
				return {
					stdout: "",
					stderr: `find: name search supports -mindepth 1 only; deeper mindepth values are not supported.\n${retryHint}\n`,
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
		}

		if (parsed._yay.extension != null && parsed._yay.type === "d")
			return { stdout: "", stderr: "0 matches.\n", exitCode: 0 };

		if (entry?.kind === "file") {
			const matches =
				(parsed._yay.type == null || parsed._yay.type === "f") &&
				(parsed._yay.minDepth == null || parsed._yay.minDepth <= 0) &&
				(parsed._yay.extension == null || entry.name.toLowerCase().endsWith(`.${parsed._yay.extension}`)) &&
				in_window(entry.updatedAt) &&
				(!typePrefix ||
					files_content_type_index_fields(entry.contentType ?? null)[typePrefix.field] === typePrefix.value);
			const paths: string[] = [];
			if (cursor == null && matches) {
				const size = parts?.some((part) => part === "%s")
					? await bash_get_db_file_byte_size({ ctx, ctxData: pathResolution.ctxData, dbFilesDoc: entry })
					: null;
				paths.push(
					render_row(
						parts,
						{ path: target.dbFilesPath, kind: entry.kind, updatedAt: entry.updatedAt, size },
						pathResolution.renderShellPath,
					),
				);
			}
			return find_output({ ...outputOptions, paths, notes: paths.length ? [] : ["0 matches."], denied: "" });
		}

		// `-maxdepth 2` and more open one folder at a time through the children listing, like `tree -L`, so
		// they read only the rows they print. With a file filter the walk would read folders it does not
		// print, so `-type f`, `--extension` and `-mindepth 2` keep the depth rules below. Name search and
		// time tests refused `-maxdepth` above.
		const levels =
			parsed._yay.maxDepth !== null &&
			parsed._yay.maxDepth >= 2 &&
			(parsed._yay.minDepth ?? 0) <= 1 &&
			(parsed._yay.type == null || parsed._yay.type === "d") &&
			parsed._yay.extension == null;
		if (levels && parsed._yay.maxDepth! > files_pending_overlay_LEVELS_MAX_DEPTH)
			return {
				stdout: "",
				stderr: `find: -maxdepth ${parsed._yay.maxDepth} is more than ${files_pending_overlay_LEVELS_MAX_DEPTH}. For the whole subtree, run find without -maxdepth.\n${FIND_USAGE}`,
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		// Name search keeps its own depth rules above. Other app reads take the depth shapes of
		// `map_find_depth`: the folder only, its children, or its whole subtree.
		const depth =
			!levels && (pathQuery == null || window)
				? map_find_depth({ minDepth: parsed._yay.minDepth, maxDepth: parsed._yay.maxDepth, shift: 0 })
				: null;
		if (depth?._nay)
			return {
				stdout: "",
				stderr: `${depth._nay.message}\n${FIND_USAGE}`,
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		// The listing holds only descendants. A matching start folder comes first.
		const startFolder =
			cursor == null &&
			entry?.kind === "folder" &&
			parsed._yay.type !== "f" &&
			parsed._yay.extension == null &&
			!typePrefix &&
			in_window(entry.updatedAt) &&
			(parsed._yay.minDepth == null || parsed._yay.minDepth === 0) &&
			(pathQuery == null
				? levels || depth?._yay != null
				: pathScan
					? parsed._yay.maxDepth !== 1 && entry.path.toLowerCase().includes(pathQuery.toLowerCase())
					: name_words_match(entry.name, pathQuery))
				? render_row(
						parts,
						{ path: entry.path, kind: entry.kind, updatedAt: entry.updatedAt, size: null },
						pathResolution.renderShellPath,
					)
				: null;
		if (quit && startFolder !== null)
			return find_output({ ...outputOptions, paths: [startFolder], notes: [], denied: "" });

		const listArgs = {
			agentSource: pathResolution.ctxData.agentSource,
			organizationId: pathResolution.ctxData.organizationId,
			workspaceId: pathResolution.ctxData.workspaceId,
			visibilityUserId: pathResolution.ctxData.userId,
			subject: { kind: "user" as const, userId: pathResolution.ctxData.userId, plugin: null },
			overlayUserId: pathResolution.fs.overlayUserId,
			folderPath: target.dbFilesPath,
			numItems: pageSize,
			cursor,
			...(parsed._yay.type === "f" || parsed._yay.extension != null
				? { kind: "file" as const }
				: parsed._yay.type === "d"
					? { kind: "folder" as const }
					: {}),
			...(parsed._yay.extension == null ? {} : { lowercaseExtension: parsed._yay.extension }),
		};
		// Name word search on saved rows, then a second search on the user's drafts. With a folder, each
		// draft is checked to be under it.
		const searched =
			pathQuery != null && !pathScan && !window
				? await files_pending_overlay_search_name(ctx, { ...listArgs, query: pathQuery })
				: null;
		const result =
			searched ??
			(pathScan
				? await list_path_matches(ctx, {
						// The checks above allow only -maxdepth 1 and -mindepth 1 here. A listing never holds
						// the folder itself, so -mindepth 1 changes nothing.
						list: { ...listArgs, mode: parsed._yay.maxDepth === 1 ? "children" : "subtree", order: "asc" },
						query: pathQuery!,
					})
				: levels
					? await files_pending_overlay_list_levels(ctx, {
							...listArgs,
							maxDepth: parsed._yay.maxDepth!,
							foldersOnly: parsed._yay.type === "d",
						})
					: !depth?._yay || depth._yay.maxDepth === 0
						? Result({ _yay: { items: [], continueCursor: null, isDone: true } })
						: await files_pending_overlay_list(ctx, {
								...listArgs,
								mode: depth._yay.maxDepth === 1 ? "children" : "subtree",
								order: "asc",
								...(window ? { updated: window } : {}),
							}));
		if (result._nay)
			return {
				stdout: "",
				stderr:
					result._nay.name === "permission_denied"
						? `find: '${target.absoluteShellPath}': Permission denied\n`
						: `find: ${result._nay.message}\n`,
				exitCode: bash_COMMAND_EXIT_FAILURE,
			};
		const rows = result._yay.items.filter(
			(item) =>
				!window ||
				((pathQuery === undefined || name_words_match(item.name, pathQuery)) &&
					// Like the type index, a type search lists only files the caller can open.
					(!typePrefix ||
						(!item.locked &&
							files_content_type_index_fields(item.contentType)[typePrefix.field] === typePrefix.value))),
		);
		const paths = rows.map((item) => render_row(parts, item, pathResolution.renderShellPath));
		if (startFolder !== null) paths.unshift(startFolder);
		const denied = denied_lines(
			"denied" in result._yay ? result._yay.denied : undefined,
			pathResolution.renderShellPath,
			quit ? rows[0]?.path : undefined,
		);
		// Name search gaps: moved-in folders too deep to search, or a search that hit 1,024 rows.
		const notes = await page_notes(result._yay, paths.length, {
			now: window ? now : undefined,
			notes: searched?._yay?.notes,
		});
		return find_output({ ...outputOptions, paths, notes, denied });
	});
}

import { defineCommand, type Command } from "just-bash/browser";
import type { ActionCtx } from "../convex/_generated/server.js";
import { Result } from "common/errors-as-values-utils.ts";
import {
	files_metadata_FIELD_PATH_MAX_LENGTH,
	files_metadata_FIELD_SEGMENT_REGEX,
	files_metadata_METADATA_KEY_REGEX,
	files_metadata_SEARCH_VALUE_MAX_LENGTH,
	files_metadata_parse_maybe_date,
	type files_metadata_SearchPlan,
} from "../shared/files-metadata.ts";
import {
	bash_cursor_id_create,
	bash_cursor_id_resolve,
	bash_normalize_path,
	bash_parse_limit,
	bash_read_option_value,
	bash_resolve_path,
	bash_shell_arg_quote,
	bash_resolve_db_files_shell_path,
	bash_COMMAND_EXIT_FAILURE,
	bash_COMMAND_EXIT_USAGE,
	bash_DbFilesPermissionDeniedError,
	type bash_DbFilesRoots,
} from "./bash-utils.ts";
import { files_pending_overlay_list } from "./files-pending-overlay.ts";
import { files_metadata_read_full_page } from "./files-metadata-read.ts";

const SUPPORTED_METADATA_KINDS = new Set(["frontmatter", "metadata"]);
const SEARCH_USAGE =
	"Usage: meta search --where '<json>' [--format paths|json] [--path <folder>] [--limit N] [--cursor CURSOR]\n" +
	"Use prefix and range at the workspace root. Use eq or exists in folders and mounts. For long keys, check mounted files with meta get <path>. For workspace files, search at the root and filter paths with grep.\n";

type MetaCommandSearchFormat = "paths" | "json";
type MetaCommandGetFormat = "text" | "json";

function is_record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parse_field_path(value: unknown) {
	if (typeof value !== "string") {
		return Result({ _nay: { message: "meta search fields must be strings." } });
	}
	// The index keeps no longer field, so a search for one would wrongly find nothing.
	if (value.length > files_metadata_FIELD_PATH_MAX_LENGTH) {
		return Result({
			_nay: { message: `meta search fields can have at most ${files_metadata_FIELD_PATH_MAX_LENGTH} characters.` },
		});
	}
	const dotIndex = value.indexOf(".");
	if (dotIndex <= 0 || dotIndex === value.length - 1) {
		return Result({
			_nay: {
				message: "meta search fields must be qualified, for example frontmatter.from or metadata.created-by.",
			},
		});
	}
	const kind = value.slice(0, dotIndex);
	if (!SUPPORTED_METADATA_KINDS.has(kind)) {
		return Result({
			_nay: {
				message: `Unsupported metadata kind "${kind}". Supported kinds: frontmatter, metadata.`,
			},
		});
	}

	// A metadata key is flat, so everything after the first dot is one key and a second dot is a
	// mistake. Frontmatter keeps its dotted path, because YAML frontmatter can nest.
	if (kind === "metadata") {
		if (!files_metadata_METADATA_KEY_REGEX.test(value.slice(dotIndex + 1))) {
			return Result({
				_nay: {
					message:
						"meta search metadata keys are flat and may contain only letters, numbers, underscores, hyphens, and colons, for example metadata.created-by.",
				},
			});
		}

		return Result({ _yay: value });
	}

	const segments = value.slice(dotIndex + 1).split(".");
	if (segments.some((segment) => !files_metadata_FIELD_SEGMENT_REGEX.test(segment))) {
		return Result({
			_nay: {
				message: "meta search field segments may contain only letters, numbers, underscores, and hyphens.",
			},
		});
	}
	return Result({ _yay: value });
}

function parse_eq_value(value: unknown) {
	if (typeof value === "string" || typeof value === "boolean") {
		return Result({ _yay: value });
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return Result({ _yay: value });
	}
	return Result({
		_nay: {
			message: "eq supports string, number, and boolean values. Null, arrays, and objects are not searchable values.",
		},
	});
}

function parse_binary_args(value: unknown, operator: string) {
	if (!Array.isArray(value) || value.length !== 2) {
		return Result({ _nay: { message: `${operator} must be an array like ["frontmatter.field", value].` } });
	}
	const fieldPath = parse_field_path(value[0]);
	if (fieldPath._nay) {
		return fieldPath;
	}
	// The index cuts longer strings, so a longer value could match the wrong files.
	if (typeof value[1] === "string" && value[1].length > files_metadata_SEARCH_VALUE_MAX_LENGTH) {
		return Result({
			_nay: {
				message: `meta search values can have at most ${files_metadata_SEARCH_VALUE_MAX_LENGTH.toLocaleString("en-US")} characters.`,
			},
		});
	}
	return Result({ _yay: { fieldPath: fieldPath._yay, value: value[1] } });
}

function parse_range_bound(value: unknown, key: string) {
	if (value === undefined) {
		return Result({ _yay: undefined });
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return Result({ _yay: { valueKind: "number" as const, value } });
	}
	// Use the extraction recognizer so a date bound can only match timestamps the index wrote.
	if (typeof value === "string") {
		const timestamp = files_metadata_parse_maybe_date(value);
		if (timestamp !== null) {
			return Result({ _yay: { valueKind: "maybe_date" as const, value: timestamp } });
		}
	}
	return Result({
		_nay: { message: `range.${key} supports number and ISO date string values only, such as 2026-07-29.` },
	});
}

function parse_search_where_json(whereJson: string) {
	let parsed: unknown;
	try {
		parsed = JSON.parse(whereJson);
	} catch {
		return Result({ _nay: { message: "meta search --where must be valid JSON." } });
	}
	if (!is_record(parsed)) {
		return Result({ _nay: { message: "meta search --where must be a JSON object." } });
	}

	if ("and" in parsed || "or" in parsed) {
		return Result({
			_nay: {
				message:
					"meta search supports one indexed field predicate per command. Run multiple meta search commands and combine path output in the shell for AND, OR, or multi-value matching.",
			},
		});
	}
	if ("not" in parsed || "neq" in parsed || "missing" in parsed || "without" in parsed) {
		return Result({
			_nay: { message: "meta search only supports positive predicates: exists, eq, prefix, and range." },
		});
	}

	// Exactly one predicate key is allowed. Extra keys (e.g. a second `eq`, or a stray `eq2`)
	// must be rejected rather than silently dropped, so a caller cannot believe a combined
	// AND query ran when only the first matched key was applied.
	if (Object.keys(parsed).length > 1) {
		return Result({
			_nay: {
				message:
					"meta search supports one indexed field predicate per command. Run multiple meta search commands and combine path output in the shell for AND, OR, or multi-value matching.",
			},
		});
	}

	if ("exists" in parsed) {
		const fieldPath = parse_field_path(parsed.exists);
		if (fieldPath._nay) {
			return fieldPath;
		}
		return Result({ _yay: { op: "exists", fieldPath: fieldPath._yay } satisfies files_metadata_SearchPlan });
	}

	if ("eq" in parsed) {
		const args = parse_binary_args(parsed.eq, "eq");
		if (args._nay) {
			return args;
		}
		const value = parse_eq_value(args._yay.value);
		if (value._nay) {
			return value;
		}
		return Result({
			_yay: {
				op: "eq",
				fieldPath: args._yay.fieldPath,
				value: value._yay,
			} satisfies files_metadata_SearchPlan,
		});
	}

	if ("prefix" in parsed) {
		const args = parse_binary_args(parsed.prefix, "prefix");
		if (args._nay) {
			return args;
		}
		if (typeof args._yay.value !== "string") {
			return Result({ _nay: { message: "prefix supports string values only." } });
		}
		return Result({
			_yay: {
				op: "prefix",
				fieldPath: args._yay.fieldPath,
				value: args._yay.value,
			} satisfies files_metadata_SearchPlan,
		});
	}

	// Show the exact bounds-object shape in range errors. Agents often send [field, min, max] or
	// [field, n] and then repeat the same invalid shape after a generic array error.
	if ("range" in parsed) {
		const rangeShapeMessage =
			'range takes a field and a bounds object, e.g. {"range":["frontmatter.estimate",{"gte":5,"lte":120}]} or {"range":["frontmatter.realStartTime",{"gte":"2026-07-27","lt":"2026-08-02"}]} (use any of gte, gt, lte, lt).';
		const args = parse_binary_args(parsed.range, "range");
		if (args._nay) {
			return Result({ _nay: { message: rangeShapeMessage } });
		}
		if (!is_record(args._yay.value)) {
			return Result({ _nay: { message: rangeShapeMessage } });
		}
		const gte = parse_range_bound(args._yay.value.gte, "gte");
		const gt = parse_range_bound(args._yay.value.gt, "gt");
		const lte = parse_range_bound(args._yay.value.lte, "lte");
		const lt = parse_range_bound(args._yay.value.lt, "lt");
		for (const bound of [gte, gt, lte, lt]) {
			if (bound._nay) {
				return bound;
			}
		}
		const bounds = [gte._yay, gt._yay, lte._yay, lt._yay].filter((bound) => bound !== undefined);
		if (bounds.length === 0) {
			return Result({ _nay: { message: "range requires at least one bound: gte, gt, lte, or lt." } });
		}
		// Keep every range on one indexed value kind. Mixed bounds do not identify which kind to scan.
		const valueKind = bounds[0].valueKind;
		if (bounds.some((bound) => bound.valueKind !== valueKind)) {
			return Result({
				_nay: { message: "range bounds must be one kind: use all numbers or all ISO date strings." },
			});
		}
		return Result({
			_yay: {
				op: "range",
				fieldPath: args._yay.fieldPath,
				valueKind,
				...(gte._yay === undefined ? {} : { gte: gte._yay.value }),
				...(gt._yay === undefined ? {} : { gt: gt._yay.value }),
				...(lte._yay === undefined ? {} : { lte: lte._yay.value }),
				...(lt._yay === undefined ? {} : { lt: lt._yay.value }),
			} satisfies files_metadata_SearchPlan,
		});
	}

	return Result({
		_nay: { message: "meta search only supports positive predicates: exists, eq, prefix, and range." },
	});
}

function parse_search_args(args: string[], options: { cwd: string }) {
	let limitValue: string | undefined;
	let cursor: string | null = null;
	let pathValue: string | undefined;
	let whereJson: string | undefined;
	let format: MetaCommandSearchFormat = "paths";

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--limit") {
			const value = bash_read_option_value("meta search", args, index, "--limit");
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
			const value = bash_read_option_value("meta search", args, index, "--cursor");
			if (value._nay) return value;
			cursor = value._yay.value.trim();
			index++;
			continue;
		}
		if (arg.startsWith("--cursor=")) {
			cursor = arg.slice("--cursor=".length).trim();
			continue;
		}
		if (arg === "--path") {
			const value = bash_read_option_value("meta search", args, index, "--path");
			if (value._nay) return value;
			pathValue = value._yay.value.trim();
			index++;
			continue;
		}
		if (arg.startsWith("--path=")) {
			pathValue = arg.slice("--path=".length).trim();
			continue;
		}
		if (arg === "--where") {
			const value = bash_read_option_value("meta search", args, index, "--where");
			if (value._nay) return value;
			whereJson = value._yay.value;
			index++;
			continue;
		}
		if (arg.startsWith("--where=")) {
			whereJson = arg.slice("--where=".length);
			continue;
		}
		if (arg === "--format") {
			const value = bash_read_option_value("meta search", args, index, "--format");
			if (value._nay) return value;
			if (value._yay.value !== "paths" && value._yay.value !== "json") {
				return Result({ _nay: { message: "meta search: --format must be paths or json" } });
			}
			format = value._yay.value;
			index++;
			continue;
		}
		if (arg.startsWith("--format=")) {
			const value = arg.slice("--format=".length);
			if (value !== "paths" && value !== "json") {
				return Result({ _nay: { message: "meta search: --format must be paths or json" } });
			}
			format = value;
			continue;
		}
		return Result({ _nay: { message: `meta search: unsupported argument ${arg}` } });
	}

	if (whereJson == null || whereJson.trim() === "") {
		return Result({ _nay: { message: "meta search: missing --where JSON expression" } });
	}
	const plan = parse_search_where_json(whereJson);
	if (plan._nay) {
		return plan;
	}
	const limit = bash_parse_limit({ command: "meta search", value: limitValue, defaultLimit: 20, maxLimit: 100 });
	if (limit._nay) {
		return limit;
	}

	// Resolve the user-facing folder scope to an absolute shell path; the handler classifies it
	// (workspace vs. mount) and verifies it is an existing folder.
	let pathShell: string | undefined;
	if (pathValue != null) {
		if (pathValue === "") {
			return Result({ _nay: { message: "meta search: --path requires a non-empty folder path" } });
		}
		pathShell = bash_resolve_path(options.cwd, pathValue);
	}

	return Result({
		_yay: {
			plan: plan._yay,
			whereJson,
			limit: limit._yay.limit,
			limitNote: limit._yay.note,
			cursor,
			pathShell,
			format,
		},
	});
}

function parse_get_args(args: string[], options: { cwd: string }) {
	let format: MetaCommandGetFormat = "text";
	let pathValue: string | undefined;
	let cursor: string | null = null;
	let field: string | undefined;

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--cursor" || arg === "--field") {
			const value = bash_read_option_value("meta get", args, index, arg);
			if (value._nay) return value;
			if (arg === "--cursor") cursor = value._yay.value;
			else field = value._yay.value;
			index++;
			continue;
		}
		if (arg.startsWith("--cursor=")) {
			cursor = arg.slice("--cursor=".length);
			continue;
		}
		if (arg.startsWith("--field=")) {
			field = arg.slice("--field=".length);
			continue;
		}
		if (arg === "--format") {
			const value = bash_read_option_value("meta get", args, index, "--format");
			if (value._nay) return value;
			if (value._yay.value !== "text" && value._yay.value !== "json") {
				return Result({ _nay: { message: "meta get: --format must be text or json" } });
			}
			format = value._yay.value;
			index++;
			continue;
		}
		if (arg.startsWith("--format=")) {
			const value = arg.slice("--format=".length);
			if (value !== "text" && value !== "json") {
				return Result({ _nay: { message: "meta get: --format must be text or json" } });
			}
			format = value;
			continue;
		}
		if (arg.startsWith("-") && arg !== "-") {
			return Result({ _nay: { message: `meta get: unsupported option ${arg}` } });
		}
		if (pathValue != null) {
			return Result({ _nay: { message: "meta get: expected exactly one path" } });
		}
		pathValue = arg;
	}

	if (pathValue == null || pathValue === "") {
		return Result({ _nay: { message: "meta get: missing path" } });
	}
	// Keep an absolute shell path to choose the workspace or mount scope below.
	const pathShell = bash_resolve_path(options.cwd, pathValue);
	return Result({ _yay: { pathShell, format, cursor, field } });
}

function build_search_continuation(args: {
	renderShellPath: (dbFilesPath: string) => string;
	path: string | undefined;
	limit: number;
	cursor: string;
	whereJson: string;
	format: MetaCommandSearchFormat;
}) {
	const parts = ["Next page:", "meta", "search"];
	if (args.path != null) {
		parts.push("--path", bash_shell_arg_quote(args.renderShellPath(args.path)));
	}
	if (args.format !== "paths") {
		parts.push("--format", args.format);
	}
	parts.push(
		"--limit",
		String(args.limit),
		"--cursor",
		bash_shell_arg_quote(args.cursor),
		"--where",
		bash_shell_arg_quote(args.whereJson),
	);
	return parts.join(" ");
}

function search_result_value(result: {
	valueKind: "none" | "string" | "number" | "boolean" | "maybe_date";
	stringValue?: string;
	numberValue?: number;
	booleanValue?: boolean;
}) {
	switch (result.valueKind) {
		case "string":
			return result.stringValue;
		case "number":
			return result.numberValue;
		case "boolean":
			return result.booleanValue;
		// Print the timestamp as an ISO string. A maybe_date doc always fills numberValue, so the
		// non-null read is safe.
		case "maybe_date":
			return new Date(result.numberValue!).toISOString();
		case "none":
			return undefined;
	}
}

// The explicit `Command` return type breaks a type-inference cycle: the handler's inferred
// type would otherwise flow through internal.* into the bash action and back into this command.
export function bash_meta_command_create(ctx: ActionCtx, dbFilesRoots: bash_DbFilesRoots): Command {
	const currentWorkspacePath = dbFilesRoots.app.currentWorkspacePath;
	return defineCommand("meta", async (args, commandCtx) => {
		const subcommand = args[0];
		if (subcommand !== "search" && subcommand !== "get") {
			return {
				stdout: "",
				stderr:
					"meta: expected subcommand search or get\n" +
					SEARCH_USAGE +
					"Usage: meta get <path> [--format text|json] [--field <field>] [--cursor CURSOR]\n",
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}

		if (subcommand === "get") {
			const parsed = parse_get_args(args.slice(1), { cwd: commandCtx.cwd });
			if (parsed._nay) {
				return {
					stdout: "",
					stderr: `${parsed._nay.message}\nUsage: meta get <path> [--format text|json] [--field <field>] [--cursor CURSOR]\n`,
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}

			// meta get reads one item; classify its path to pick the workspace or mount scope.
			const target = bash_resolve_db_files_shell_path(parsed._yay.pathShell, dbFilesRoots);

			if (target.kind === "external_mounts_root" || target.kind === "external_mount_group") {
				return {
					stdout: "",
					stderr:
						`meta get: ${bash_normalize_path(parsed._yay.pathShell)} ${target.kind === "external_mounts_root" ? "is the mounts root" : "spans mount leaves"}; pick a file or folder inside one leaf.\n` +
						"Run 'ls /.mounts' to list the available mounts.\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}

			if (target.kind === "plugins_root") {
				return {
					stdout: "",
					stderr:
						`meta get: ${bash_normalize_path(parsed._yay.pathShell)} is the plugins root; pick a file or folder under /.plugins/<pluginName>.\n` +
						"Run 'ls /.plugins' to list the installed plugins.\n",
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}

			if (target.dbFilesPath == null) {
				return {
					stdout: "",
					stderr: `meta get: path must be under ${currentWorkspacePath} or /.mounts/<name>: ${bash_normalize_path(parsed._yay.pathShell)}\n`,
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}

			const result = await files_metadata_read_full_page(ctx, {
				caller: {
					kind: "path",
					args: {
						agentSource: target.ctxData.agentSource,
						organizationId: target.ctxData.organizationId,
						workspaceId: target.ctxData.workspaceId,
						userId: target.ctxData.userId,
						subject: { kind: "user", userId: target.ctxData.userId, plugin: null },
						path: target.dbFilesPath,
						overlayUserId: target.fs.overlayUserId,
					},
				},
				format: parsed._yay.format,
				field: parsed._yay.field,
				cursor: parsed._yay.cursor,
				renderPath: target.renderShellPath,
			});

			if (result._nay) {
				return {
					stdout: "",
					stderr: `meta get: ${result._nay.message}: ${target.renderShellPath(target.dbFilesPath)}\n`,
					exitCode: bash_COMMAND_EXIT_FAILURE,
				};
			}
			return { stdout: result._yay.stdout, stderr: result._yay.stderr, exitCode: 0 };
		}

		const parsed = parse_search_args(args.slice(1), { cwd: commandCtx.cwd });
		if (parsed._nay) {
			return {
				stdout: "",
				stderr: `${parsed._nay.message}\n${SEARCH_USAGE}`,
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}

		let cursor: string | null = null;
		if (parsed._yay.cursor != null) {
			const resolvedCursor = await bash_cursor_id_resolve(ctx, parsed._yay.cursor);
			if (resolvedCursor._nay) {
				return { stdout: "", stderr: `${resolvedCursor._nay.message}\n`, exitCode: bash_COMMAND_EXIT_FAILURE };
			}
			cursor = resolvedCursor._yay;
		}

		// meta search runs within exactly one indexed tree (the workspace or a single mount). The scope is the
		// explicit --path folder when given, otherwise the cwd. Classify it to pick the right scope IDs.
		const scopeShellPath = parsed._yay.pathShell ?? commandCtx.cwd;
		let scope = bash_resolve_db_files_shell_path(scopeShellPath, dbFilesRoots);
		const readsByValue = parsed._yay.plan.op === "prefix" || parsed._yay.plan.op === "range";
		if (!readsByValue && parsed._yay.pathShell == null && scope.kind === "outside_db_files") {
			scope = bash_resolve_db_files_shell_path(currentWorkspacePath, dbFilesRoots);
		}

		// A mount shares its stored tree with other versions, including at its shell root.
		if (readsByValue && (scope.dbFilesPath !== "/" || scope.fs.readOnlySource)) {
			return {
				stdout: "",
				stderr: `meta search: prefix and range search the whole workspace. For ${bash_normalize_path(scopeShellPath)}, use eq or exists in a workspace folder or one mounted source. For workspace files, run from the workspace root without --path and filter the paths with grep.\n`,
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}
		if (scope.kind === "external_mounts_root" || scope.kind === "external_mount_group") {
			return {
				stdout: "",
				stderr:
					"meta search: choose a single mount leaf to search; cd into a mount or pass --path /.mounts/<mountName>/<volumeKey> --where '<json>'.\n" +
					"Run 'ls /.mounts' to list the available mounts.\n",
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}
		if (scope.kind === "plugins_root") {
			return {
				stdout: "",
				stderr:
					"meta search: choose a single plugin to search; cd into a plugin or pass --path /.plugins/<pluginName> --where '<json>'.\n" +
					"Run 'ls /.plugins' to list the installed plugins.\n",
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}
		if (scope.dbFilesPath == null) {
			return {
				stdout: "",
				stderr: `meta search: --path must be a folder under ${currentWorkspacePath} or /.mounts/<name>: ${scopeShellPath}\n`,
				exitCode: bash_COMMAND_EXIT_USAGE,
			};
		}

		if (parsed._yay.pathShell != null && scope.dbFilesPath !== "/") {
			const scopedShellPath = scope.renderShellPath(scope.dbFilesPath);
			let scopedFolder;
			try {
				scopedFolder = await scope.fs.getEntry(scope.dbFilesPath);
			} catch (error) {
				if (!(error instanceof bash_DbFilesPermissionDeniedError)) throw error;
				return {
					stdout: "",
					stderr: `meta search: Permission denied: ${scopedShellPath}\n`,
					exitCode: bash_COMMAND_EXIT_FAILURE,
				};
			}
			if (!scopedFolder) {
				return {
					stdout: "",
					stderr: `meta search: --path folder does not exist: ${scopedShellPath}\n`,
					exitCode: bash_COMMAND_EXIT_FAILURE,
				};
			}
			if (scopedFolder.kind !== "folder") {
				return {
					stdout: "",
					stderr: `meta search: --path must be a folder: ${scopedShellPath}\n`,
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}
		}

		const path = scope.dbFilesPath !== "/" ? scope.dbFilesPath : undefined;
		const listed = await files_pending_overlay_list(ctx, {
			agentSource: scope.ctxData.agentSource,
			organizationId: scope.ctxData.organizationId,
			workspaceId: scope.ctxData.workspaceId,
			visibilityUserId: scope.ctxData.userId,
			subject: { kind: "user", userId: scope.ctxData.userId, plugin: null },
			overlayUserId: scope.fs.overlayUserId,
			folderPath: path ?? "/",
			metadataScopeLabel: scope.renderShellPath(scope.dbFilesPath),
			metadataMount: !!scope.fs.readOnlySource,
			mode: "metadata",
			plan: parsed._yay.plan,
			order: "asc",
			// A guest cannot open the workspace root. These two read the whole open area by value,
			// then drop unreadable rows. A guest could see an empty page that still has a next page, and so
			// learn that values of files the guest cannot see match. With ranges it could find a hidden
			// number.
			//
			// To lift this limit, the read must touch only what the guest can open: a search engine that
			// filters by access inside the engine, or an index of the items shared with each guest that
			// is sorted by value.
			requireRoot: readsByValue,
			numItems: parsed._yay.limit,
			cursor,
		});
		if (listed._nay) {
			if (listed._nay.name === "metadata_bound_too_long") {
				let hint = "Try the workspace root and filter the paths with grep, or use meta get <path> for one file.";
				if (scope.fs.readOnlySource) hint = "Use meta get <path> for a file in this mount.";
				else if (!path) hint = "Search a smaller folder or use meta get <path> for a file.";
				return {
					stdout: "",
					stderr: `meta search: ${listed._nay.message} ${hint}\n`,
					exitCode: bash_COMMAND_EXIT_USAGE,
				};
			}
			// The root checks give this name: `requireRoot` above for `prefix` and `range`, and the walk's
			// own start for `eq` and `exists` at the root. Say how to fix each one.
			//
			// A caller who lost the workspace between two pages gets the name too. The same text is
			// fine for them, because it still starts with "Permission denied".
			if ("name" in listed._nay && listed._nay.name === "permission_denied") {
				return {
					stdout: "",
					stderr: readsByValue
						? `meta search: Permission denied: prefix and range read the whole workspace, so they need access to ${scope.renderShellPath("/")}. Use eq or exists with --path <a private space you can open>.\n`
						: `meta search: Permission denied: ${scope.renderShellPath("/")}. Pass --path <a private space you can open>.\n`,
					exitCode: bash_COMMAND_EXIT_FAILURE,
				};
			}
			return { stdout: "", stderr: `meta search: ${listed._nay.message}\n`, exitCode: bash_COMMAND_EXIT_FAILURE };
		}
		const result = listed._yay;

		// An item can match through multiple metadata values; command output lists each path once.
		const dedupedItems = [
			...new Map(result.items.map((item) => [`${item.target.kind}:${item.target.id}`, item])).values(),
		].flatMap((item) => (item.match ? [{ ...item, ...item.match }] : []));
		const nextCursor =
			result.isDone || result.continueCursor == null
				? null
				: await bash_cursor_id_create(ctx, dbFilesRoots.app.fs.ctxData.userId, result.continueCursor);
		const limitNote = parsed._yay.limitNote ? `${parsed._yay.limitNote}\n` : "";
		if (parsed._yay.format === "json") {
			return {
				stdout: `${JSON.stringify(
					{
						results: dedupedItems.map((item) => ({
							path: scope.renderShellPath(item.path),
							target: item.target,
							field: item.fieldPath,
							valueKind: item.valueKind,
							matchedValue: search_result_value(item),
							metadataKind: item.metadataKind,
							sourceKind: item.sourceKind,
						})),
						nextCursor,
					},
					null,
					2,
				)}\n`,
				stderr: limitNote,
				exitCode: 0,
			};
		}

		const stdout =
			dedupedItems.length === 0 ? "" : `${dedupedItems.map((item) => scope.renderShellPath(item.path)).join("\n")}\n`;
		const stderr =
			nextCursor == null
				? limitNote
				: `${limitNote}${build_search_continuation({
						renderShellPath: scope.renderShellPath,
						path,
						limit: parsed._yay.limit,
						cursor: nextCursor,
						whereJson: parsed._yay.whereJson,
						format: parsed._yay.format,
					})}\n`;
		return { stdout, stderr, exitCode: 0 };
	});
}

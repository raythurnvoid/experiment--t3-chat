import { describe, expect, test } from "vitest";
import {
	files_search_query_folder_path,
	files_search_query_format_value,
	files_search_query_parse,
	files_search_query_parse_field,
	files_search_query_quote,
	files_search_query_field_path_is_valid,
	files_search_query_field_paths,
	files_search_query_FIELD_PATH_MAX_LENGTH,
	files_search_query_serialize,
	files_search_query_to_plans,
	files_search_query_typing_token,
	search_content_snippet,
	type files_search_query_Filter,
} from "./files-search-query.ts";

function parse_one(query: string): files_search_query_Filter {
	const parsed = files_search_query_parse(query);
	expect(parsed.filters).toHaveLength(1);
	return parsed.filters[0]!;
}

const ONE_CLAUSE_PROBLEM =
	"Search for words or one filter, not both. You can also add a folder, like file.path:/tasks/**";
const NOT_PROBLEM =
	"Search has no NOT. The folder table can find a missing file.extension or file.size, like !file.extension:*";

describe("files_search_query_parse", () => {
	test("splits filters from free text and keeps the raw token", () => {
		const parsed = files_search_query_parse("  recall metadata.status:open  bot ");

		expect(parsed.text).toBe("recall bot");
		expect(parsed.openQuote).toBe(false);
		expect(parsed.filters).toEqual([
			{
				raw: "metadata.status:open",
				negated: false,
				key: { namespace: "metadata", name: "status" },
				match: { op: "eq", value: "open", quoted: false },
				problem: ONE_CLAUSE_PROBLEM,
			},
		]);
	});

	test("reads every value form", () => {
		expect(parse_one("metadata.status:*").match).toEqual({ op: "exists" });
		expect(parse_one("metadata.title:Recall*").match).toEqual({ op: "prefix", value: "Recall" });
		expect(parse_one("metadata.priority:>2").match).toEqual({ op: "range", comparator: "gt", value: "2" });
		expect(parse_one("metadata.priority:>=2").match).toEqual({ op: "range", comparator: "gte", value: "2" });
		expect(parse_one("metadata.due:<2026-10-01").match).toEqual({ op: "range", comparator: "lt", value: "2026-10-01" });
		expect(parse_one("metadata.due:<=2026-09-30").match).toEqual({
			op: "range",
			comparator: "lte",
			value: "2026-09-30",
		});
		expect(parse_one('metadata.assignee:"Denys Voloshyn"').match).toEqual({
			op: "eq",
			value: "Denys Voloshyn",
			quoted: true,
		});
		expect(parse_one('metadata.note:"say \\"hi\\""').match).toEqual({ op: "eq", value: 'say "hi"', quoted: true });
	});

	test("reads negation and the reserved namespaces", () => {
		const negated = parse_one("!metadata.status:done");
		expect(negated.negated).toBe(true);
		expect(negated.raw).toBe("!metadata.status:done");

		expect(parse_one("frontmatter.status:open").key).toEqual({ namespace: "frontmatter", name: "status" });
		expect(parse_one("metadata.status:open").key).toEqual({ namespace: "metadata", name: "status" });
		expect(parse_one("file.path:/tasks").key).toEqual({ namespace: "file", name: "path" });
	});

	test("a key with no namespace is free text", () => {
		for (const token of ["status:open", "sender.name:Alice", "file:x", "!status:done", "http:x"]) {
			const parsed = files_search_query_parse(token);
			expect(parsed.filters).toEqual([]);
			expect(parsed.text).toBe(token);
		}
	});

	test("a key holds no colon, so a quoted key is free text", () => {
		for (const token of ['metadata."slack:message-id":123', '"metadata.slack:message-id":123']) {
			const parsed = files_search_query_parse(token);
			expect(parsed.filters).toEqual([]);
			expect(parsed.text).toBe(token);
		}
		// The first colon ends the key, so the rest is the value.
		const filter = parse_one("metadata.slack:message-id");
		expect(filter.key).toEqual({ namespace: "metadata", name: "slack" });
		expect(filter.match).toEqual({ op: "eq", value: "message-id", quoted: false });
	});

	test("keeps text that only looks like a filter as free text", () => {
		expect(files_search_query_parse("-status:done").filters).toEqual([]);
		expect(files_search_query_parse("-status:done").text).toBe("-status:done");
		expect(files_search_query_parse("a/b:c").filters).toEqual([]);
		expect(files_search_query_parse("http://localhost:5173/w/personal/home/files?nodeId=abc")).toEqual({
			filters: [],
			text: "http://localhost:5173/w/personal/home/files?nodeId=abc",
			openQuote: false,
		});
		// A link pasted after a chip is still a link, not a filter on the key `http`.
		const withChip = files_search_query_parse(
			"metadata.status:open https://localhost:5173/w/personal/home/files?nodeId=abc",
		);
		expect(withChip.filters.map((filter) => filter.raw)).toEqual(["metadata.status:open"]);
		expect(withChip.text).toBe("https://localhost:5173/w/personal/home/files?nodeId=abc");
	});

	test("keeps one clause and one folder, and refuses every other chip and a NOT", () => {
		const problems = (query: string) => files_search_query_parse(query).filters.map((filter) => filter.problem);

		expect(problems("metadata.a:1 file.path:/tasks/**")).toEqual([null, null]);
		expect(problems("file.path:/tasks/** notes")).toEqual([null]);
		expect(problems("file.link:public")).toEqual([null]);
		expect(problems("metadata.a:1 metadata.b:2")).toEqual([null, ONE_CLAUSE_PROBLEM]);
		expect(problems("notes file.link:public")).toEqual([ONE_CLAUSE_PROBLEM]);
		expect(problems('notes file.content:"annual report"')).toEqual([ONE_CLAUSE_PROBLEM]);
		expect(problems("file.path:/a file.path:/b")).toEqual([null, ONE_CLAUSE_PROBLEM]);
		expect(problems("!metadata.status:done")).toEqual([NOT_PROBLEM]);
		expect(problems("!metadata.status:*")).toEqual([NOT_PROBLEM]);
		expect(problems("metadata.status:!done")).toEqual([NOT_PROBLEM]);
		// A chip with its own problem does not take the clause, so the next chip still can.
		expect(problems("metadata.a: metadata.b:2")).toEqual([
			"Filter needs a value right after the colon. Use * for any value",
			null,
		]);
		// A refused chip runs nothing.
		expect(files_search_query_to_plans(files_search_query_parse("metadata.a:1 metadata.b:2").filters[1]!)).toEqual([]);
	});

	test("refuses a range or a prefix inside a folder, and a folder too deep to search", () => {
		const problems = (query: string) => files_search_query_parse(query).filters.map((filter) => filter.problem);
		const folderRangeProblem =
			"A folder works with words, exact values and any value. Remove the folder to compare numbers or dates";
		const tooDeepProblem = "Search up to 11 folder levels deep, or 10 for direct children. Choose a folder higher up.";
		const elevenLevels = `/${Array.from({ length: 11 }, (_, index) => `f${index}`).join("/")}`;

		expect(problems("file.path:/tasks/** metadata.priority:>2")).toEqual([null, folderRangeProblem]);
		expect(problems("metadata.title:Rec* file.path:/tasks/**")).toEqual([folderRangeProblem, null]);
		expect(problems("metadata.priority:>2")).toEqual([null]);
		// `/**` at the root scopes nothing, so a range or a prefix still runs.
		expect(problems("file.path:/** metadata.priority:>2")).toEqual([null, null]);
		expect(problems(`file.path:${elevenLevels}/** notes`)).toEqual([null]);
		expect(problems(`file.path:${elevenLevels}/f12/** notes`)).toEqual([tooDeepProblem]);
		expect(problems(`file.path:${elevenLevels}/f12/** metadata.a:*`)).toEqual([tooDeepProblem, null]);
		// `/*` reads one more ancestor field, so it reaches one level less deep.
		expect(problems(`file.path:${elevenLevels.slice(0, elevenLevels.lastIndexOf("/"))}/* notes`)).toEqual([null]);
		expect(problems(`file.path:${elevenLevels}/* notes`)).toEqual([tooDeepProblem]);
		// An exact path alone does not scope anything, so its depth does not matter.
		expect(problems(`file.path:${elevenLevels}/f12`)).toEqual([null]);
	});

	test("reads file.path as an exact path or a folder glob", () => {
		const problems = (query: string) => files_search_query_parse(query).filters.map((filter) => filter.problem);

		expect(parse_one("file.path:/tasks/a.md").match).toEqual({ op: "eq", value: "/tasks/a.md", quoted: false });
		expect(parse_one("file.path:/tasks/*").match).toEqual({ op: "folder", path: "/tasks", depth: "children" });
		expect(parse_one("file.path:tasks/**").match).toEqual({ op: "folder", path: "/tasks", depth: "all" });
		expect(parse_one('file.path:"/my tasks/"**').match).toEqual({ op: "folder", path: "/my tasks", depth: "all" });
		expect(parse_one("file.path:/*").match).toEqual({ op: "folder", path: "/", depth: "children" });
		expect(parse_one("file.path:/tasks*").problem).toBe("Use /* or /** after a folder name, like file.path:/tasks/**");

		// A glob scopes a clause, and an exact path stands alone.
		expect(problems("file.path:/tasks/**")).toEqual(["Add words or a filter to search inside the folder"]);
		expect(problems("file.path:/tasks notes")).toEqual([
			"Add /* to search this folder or /** to search all its subfolders, like file.path:/tasks/**",
		]);
		expect(problems("file.path:/* notes")).toEqual([null]);
		expect(problems("file.path:/tasks/* metadata.status:open")).toEqual([
			"/* works with words only. Use /** with a filter",
			null,
		]);
	});

	test("file.content can search a top-level space", () => {
		expect(parse_one('file.content:"annual report"').match).toEqual({ op: "eq", value: "annual report", quoted: true });
		expect(parse_one("file.content:report").problem).toBeNull();
		expect(parse_one("file.content:rep*").problem).toBe('file.content takes words, like file.content:"annual report"');
		expect(parse_one("file.content:*").problem).toBe("file.content needs a value");
		expect(
			files_search_query_parse("file.content:report file.path:/tasks/**").filters.map((filter) => filter.problem),
		).toEqual([null, null]);
		expect(
			files_search_query_parse("file.content:report file.path:/tasks/archive/**").filters.map((filter) => filter.problem),
		).toEqual(["Search contents in General or a private space.", null]);
		expect(
			files_search_query_parse("file.content:report file.path:/**").filters.map((filter) => filter.problem),
		).toEqual([null, null]);
	});

	test("refuses a metadata value over 1,024 characters, because the index cuts longer values", () => {
		const problems = (query: string) => files_search_query_parse(query).filters.map((filter) => filter.problem);
		const tooLongProblem = "Search values can have at most 1,024 characters";

		expect(problems(`metadata.title:${"a".repeat(1024)}`)).toEqual([null]);
		expect(problems(`frontmatter.title:"${"a".repeat(1024)}"*`)).toEqual([null]);
		expect(problems(`metadata.title:${"a".repeat(1025)}`)).toEqual([tooLongProblem]);
		expect(problems(`frontmatter.title:"${"a".repeat(1025)}"*`)).toEqual([tooLongProblem]);
	});

	test("refuses a field over the field path limit, because the index keeps no docs for it", () => {
		const problems = (query: string) => files_search_query_parse(query).filters.map((filter) => filter.problem);
		const atLimit = `frontmatter.${"k".repeat(files_search_query_FIELD_PATH_MAX_LENGTH - "frontmatter.".length)}`;

		expect(problems(`${atLimit}:open`)).toEqual([null]);
		expect(problems(`${atLimit}k:open`), "a field over the limit").toEqual([
			`Fields can have at most ${files_search_query_FIELD_PATH_MAX_LENGTH} characters`,
		]);
	});

	test("reports why a filter cannot run and still keeps it", () => {
		// `metadata.status: open` is the YAML habit. The message says where the value has to go.
		expect(parse_one("metadata.status:").problem).toBe(
			"Filter needs a value right after the colon. Use * for any value",
		);
		expect(parse_one("metadata.priority:>high").problem).toBe(
			"Ranges need a number or a date like 2026-09-04. Quote the value to search it as text",
		);
		// The generic range hint says to quote the value, so a bound that already is gets its own message.
		expect(parse_one('metadata.due:>"2026-09-04"').problem).toBe(
			"Ranges take the number or the date without quotes, like metadata.priority:>2",
		);
		expect(parse_one("metadata.due:>'2026-09-04'").problem).toBe(
			"Ranges take the number or the date without quotes, like metadata.priority:>2",
		);
		expect(parse_one("metadata.due:>2026-09-04").problem).toBeNull();
		expect(parse_one("file.ext:md").problem).toBe("Unknown file field. Use file.path, file.content, file.link");
		// The key problem comes before the value problem.
		expect(parse_one("file.ext:").problem).toBe("Unknown file field. Use file.path, file.content, file.link");
		expect(parse_one("file.path:tasks*").problem).toBe("Use /* or /** after a folder name, like file.path:/tasks/**");
		expect(parse_one("file.path:*").problem).toBe("file.path needs a value");
		expect(parse_one("frontmatter.a..b:x").problem).toBe(
			"Frontmatter keys use letters, digits, _ and -, joined by dots",
		);
		expect(parse_one("metadata.a.b:x").problem).toBe("Metadata keys use letters, digits, _ and -");
		expect(parse_one("metadata..b:x").problem).toBe("Metadata keys use letters, digits, _ and -");
		expect(parse_one('metadata.status:"open"x').problem).toBe("Nothing can follow the closing quote");
		expect(parse_one("metadata.assignee:'Denys").problem).toBe('Use double quotes, like metadata.status:"in progress"');
		expect(parse_one("metadata.priority:=2").problem).toBe(
			"Drop the =. A plain value is an exact match, like metadata.priority:2",
		);
		// `metadata.priority:> 2` ends the token at the space, so the bound is missing.
		expect(parse_one("metadata.priority:>=").problem).toBe(
			"Put the number or the date right after >=, like metadata.priority:>=2",
		);
		// A file field explains its own empty value, instead of "use *" that the field then refuses.
		expect(parse_one("file.path:").problem).toBe("file.path needs a value");
	});

	test("refuses the file chips search no longer runs, before any value problem", () => {
		expect(parse_one("file.name:readme").problem).toBe("Type the name as plain text");
		expect(parse_one("file.extension:*.md").problem).toBe(
			"file.extension is not supported in search. Use the folder table filters",
		);
		expect(parse_one("file.kind:").problem).toBe("file.kind is not supported in search. Use the folder table filters");
		expect(parse_one("file.updated:>abc").problem).toBe(
			"file.updated is not supported in search. Use the folder table filters",
		);
		expect(parse_one("file.size:").problem).toBe("file.size is not supported in search. Use the folder table filters");
	});

	test("file.link takes only public, in any case", () => {
		expect(parse_one("file.link:public").problem).toBeNull();
		expect(parse_one("file.link:Public").problem).toBeNull();
		expect(parse_one("file.link:PUBLIC").problem).toBeNull();
		expect(parse_one("!file.link:public").negated).toBe(true);
		expect(parse_one("file.link:pub*").problem).toBe("file.link takes public, like file.link:public");
		expect(parse_one("file.link:public*").problem).toBe("file.link takes public, like file.link:public");
		expect(parse_one("file.link:private").problem).toBe("file.link takes public, like file.link:public");
		expect(parse_one("file.link:*").problem).toBe("file.link needs a value");
		expect(parse_one("file.link:").problem).toBe("file.link needs a value");
		expect(parse_one("file.link:>public").problem).toBe("file.link does not support ranges");
		// A link filter never asks the metadata index.
		expect(files_search_query_to_plans(parse_one("file.link:public"))).toEqual([]);
	});

	test("closes an open quote in the last token and still flags it", () => {
		const parsed = files_search_query_parse('metadata.status:open metadata.assignee:"Denys Vol');
		expect(parsed.openQuote).toBe(true);
		expect(parsed.filters.map((filter) => filter.raw)).toEqual([
			"metadata.status:open",
			'metadata.assignee:"Denys Vol"',
		]);
		expect(parsed.filters[1]!.match).toEqual({ op: "eq", value: "Denys Vol", quoted: true });
		expect(files_search_query_parse('"hi metadata.status:open').text).toBe('"hi metadata.status:open"');
		// A backslash right before the added quote would escape it, so it is escaped first.
		expect(parse_one('metadata.note:"abc\\').raw).toBe('metadata.note:"abc\\\\"');
		expect(parse_one('metadata.note:"abc\\').match).toEqual({ op: "eq", value: "abc\\", quoted: true });
		// Two backslashes are one escaped backslash, so the added quote stays a quote.
		expect(parse_one('metadata.note:"abc\\\\').raw).toBe('metadata.note:"abc\\\\"');
		expect(parse_one('metadata.note:"abc\\\\').match).toEqual({ op: "eq", value: "abc\\", quoted: true });
	});

	test("keeps the quotes around free text", () => {
		expect(files_search_query_parse('"raw media" notes').text).toBe('"raw media" notes');
	});

	test("splits on tabs and newlines, and an empty quoted key is free text", () => {
		const parsed = files_search_query_parse("metadata.status:open\tbot\nnote");
		expect(parsed.filters.map((filter) => filter.raw)).toEqual(["metadata.status:open"]);
		expect(parsed.text).toBe("bot note");
		expect(files_search_query_parse('"":x').filters).toEqual([]);
		expect(files_search_query_parse('"":x').text).toBe('"":x');
	});

	test("only a quote and a backslash are escapes inside a quoted value", () => {
		expect(parse_one('metadata.path:"C:\\Program Files"').match).toEqual({
			op: "eq",
			value: "C:\\Program Files",
			quoted: true,
		});
		expect(parse_one('metadata.note:"say \\"hi\\" \\\\ end"').match).toEqual({
			op: "eq",
			value: 'say "hi" \\ end',
			quoted: true,
		});
	});

	test("a star after the closing quote asks for a prefix with spaces", () => {
		expect(parse_one('metadata.title:"Recall the"*').match).toEqual({ op: "prefix", value: "Recall the" });
		expect(parse_one('metadata.title:"Recall the"*').problem).toBeNull();
		// Inside the quotes the star is text.
		expect(parse_one('metadata.title:"Recall the*"').match).toEqual({ op: "eq", value: "Recall the*", quoted: true });
		expect(parse_one('metadata.title:""*').problem).toBe("Nothing can follow the closing quote");
	});

	test("accepts unicode keys", () => {
		expect(parse_one("metadata.città:Roma").key).toEqual({ namespace: "metadata", name: "città" });
		expect(parse_one("metadata.città:Roma").problem).toBeNull();
	});
});

describe("files_search_query_serialize", () => {
	test("writes chips first and the text last", () => {
		const parsed = files_search_query_parse("recall metadata.status:open !metadata.type:bug");
		expect(files_search_query_serialize(parsed)).toBe("metadata.status:open !metadata.type:bug recall");
	});

	test("serializing the parsed text a second time gives the same text", () => {
		for (const query of [
			'  metadata.status:open   metadata.assignee:"Denys Voloshyn"  recall  ',
			"metadata.slack-message-id:123 metadata.città:Roma",
			"metadata.priority:>high file.size:3 metadata.status:",
			'metadata.assignee:"open quote',
			'metadata.assignee:"Den\\',
			'metadata.assignee:"Den\\\\',
			'metadata.path:"C:\\Program Files" metadata.title:"Recall the"*',
			'"raw media" notes',
			"http://localhost:5173/w/personal/home/files?nodeId=abc",
			"",
		]) {
			const parsed = files_search_query_parse(query);
			const once = files_search_query_serialize(parsed);
			const reparsed = files_search_query_parse(once);
			const twice = files_search_query_serialize(reparsed);
			expect(twice).toBe(once);
			// A serializer that dropped a chip or the text would still reach a fixed point.
			expect(reparsed.filters.map((filter) => filter.raw)).toEqual(parsed.filters.map((filter) => filter.raw));
			expect(reparsed.text).toBe(parsed.text);
		}
	});

	test("a chip made from an open quote does not swallow the chips after it", () => {
		const filters = [
			...files_search_query_parse('metadata.assignee:"Denys').filters,
			...files_search_query_parse("metadata.status:open").filters,
		];
		const reparsed = files_search_query_parse(files_search_query_serialize({ filters, text: "" }));
		expect(reparsed.filters.map((filter) => filter.raw)).toEqual(['metadata.assignee:"Denys"', "metadata.status:open"]);
	});
});

describe("files_search_query_typing_token", () => {
	test("is the last token, or nothing after a space, and keeps a quoted run together", () => {
		expect(files_search_query_typing_token("status:op")).toEqual({ start: 0, token: "status:op" });
		expect(files_search_query_typing_token("recall status:op")).toEqual({ start: 7, token: "status:op" });
		expect(files_search_query_typing_token("status:open ")).toEqual({ start: 12, token: "" });
		expect(files_search_query_typing_token('recall assignee:"Denys V')).toEqual({
			start: 7,
			token: 'assignee:"Denys V',
		});
		// A space inside an open quote is part of the value, not the end of the token.
		expect(files_search_query_typing_token('assignee:"Denys ')).toEqual({ start: 0, token: 'assignee:"Denys ' });
		expect(files_search_query_typing_token("")).toEqual({ start: 0, token: "" });
	});
});

describe("files_search_query_field_path_is_valid", () => {
	test("accepts the fields the grammar can name and nothing else", () => {
		expect(files_search_query_field_path_is_valid("frontmatter.source.channel")).toBe(true);
		expect(files_search_query_field_path_is_valid("metadata.slack-message-id")).toBe(true);
		expect(files_search_query_field_path_is_valid("metadata.slack:message-id")).toBe(false);
		expect(files_search_query_field_path_is_valid("frontmatter.a..b")).toBe(false);
		expect(files_search_query_field_path_is_valid("metadata.a.b")).toBe(false);
		expect(files_search_query_field_path_is_valid("status")).toBe(false);
		expect(files_search_query_field_path_is_valid("frontmatter.")).toBe(false);
	});

	test("accepts 160 characters and refuses 161", () => {
		expect(files_search_query_field_path_is_valid(`metadata.${"a".repeat(151)}`)).toBe(true);
		expect(files_search_query_field_path_is_valid(`metadata.${"a".repeat(152)}`)).toBe(false);
	});
});

describe("files_search_query_folder_path", () => {
	test("adds the leading slash, drops the trailing one, and keeps the root", () => {
		expect(files_search_query_folder_path("/")).toBe("/");
		expect(files_search_query_folder_path("/tasks/")).toBe("/tasks");
		expect(files_search_query_folder_path("tasks")).toBe("/tasks");
		expect(files_search_query_folder_path("//")).toBe("/");
		expect(files_search_query_folder_path("/tasks/sub//")).toBe("/tasks/sub");
	});
});

describe("files_search_query_parse_field", () => {
	const fileFields = ["name", "extension"];

	test("reads a namespace and a name, and returns null without a namespace", () => {
		expect(files_search_query_parse_field("file.name", fileFields)).toEqual({
			key: { namespace: "file", name: "name" },
			problem: null,
		});
		expect(files_search_query_parse_field("metadata.plugin-name", fileFields)).toEqual({
			key: { namespace: "metadata", name: "plugin-name" },
			problem: null,
		});
		expect(files_search_query_parse_field("frontmatter.a.b", fileFields)).toEqual({
			key: { namespace: "frontmatter", name: "a.b" },
			problem: null,
		});
		expect(files_search_query_parse_field("status", fileFields)).toBeNull();
	});

	test("checks the file names against the list the caller gives", () => {
		expect(files_search_query_parse_field("file.size", fileFields)?.problem).toBe(
			"Unknown file field. Use file.name, file.extension",
		);
		expect(files_search_query_parse_field("file.size", ["size"])?.problem).toBeNull();
	});

	test("refuses a metadata key with a colon", () => {
		expect(files_search_query_parse_field("metadata.a:b", fileFields)?.problem).toBe(
			"Metadata keys use letters, digits, _ and -",
		);
	});
});

describe("files_search_query_quote", () => {
	test("escapes a quote and a backslash", () => {
		expect(files_search_query_quote('say "hi" \\ end')).toBe('"say \\"hi\\" \\\\ end"');
	});
});

describe("files_search_query_format_value", () => {
	test("reads back as the same eq match", () => {
		for (const value of [
			"open",
			"Denys Voloshyn",
			'say "hi"',
			"",
			"*",
			"Recall*",
			">2",
			"12:30",
			"'x",
			"!done",
			"=2",
			"C:\\Program Files\\",
			'a\\"b',
		]) {
			const filter = parse_one(`metadata.status:${files_search_query_format_value(value)}`);
			expect(filter.problem).toBeNull();
			expect(filter.match).toMatchObject({ op: "eq", value });
		}
		expect(files_search_query_format_value("open")).toBe("open");
		expect(files_search_query_format_value("Denys Voloshyn")).toBe('"Denys Voloshyn"');
	});
});

describe("files_search_query_field_paths", () => {
	test("names the qualified field, and no field for a file key", () => {
		expect(files_search_query_field_paths({ namespace: "metadata", name: "status" })).toEqual(["metadata.status"]);
		expect(files_search_query_field_paths({ namespace: "frontmatter", name: "sender.name" })).toEqual([
			"frontmatter.sender.name",
		]);
		expect(files_search_query_field_paths({ namespace: "file", name: "path" })).toEqual([]);
	});
});

describe("files_search_query_to_plans", () => {
	test("expands an unquoted literal to every kind it could be", () => {
		expect(files_search_query_to_plans(parse_one("frontmatter.priority:3"))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.priority", value: "3" },
			{ op: "eq", fieldPath: "frontmatter.priority", value: 3 },
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.regression:true"))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.regression", value: "true" },
			{ op: "eq", fieldPath: "frontmatter.regression", value: true },
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.reported:2026-09-04"))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.reported", value: "2026-09-04" },
			{
				op: "range",
				fieldPath: "frontmatter.reported",
				valueKind: "maybe_date",
				gte: Date.UTC(2026, 8, 4),
				lt: Date.UTC(2026, 8, 5),
			},
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.status:open"))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.status", value: "open" },
		]);
	});

	test("a quoted literal asks the string kind only", () => {
		expect(files_search_query_to_plans(parse_one('frontmatter.priority:"3"'))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.priority", value: "3" },
		]);
	});

	test("reads the YAML spellings of numbers and booleans", () => {
		expect(files_search_query_to_plans(parse_one("frontmatter.done:True"))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.done", value: "True" },
			{ op: "eq", fieldPath: "frontmatter.done", value: true },
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.weight:.5"))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.weight", value: ".5" },
			{ op: "eq", fieldPath: "frontmatter.weight", value: 0.5 },
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.n:1e3"))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.n", value: "1e3" },
			{ op: "eq", fieldPath: "frontmatter.n", value: 1000 },
		]);
		// Hex and octal are core-schema integers too. Binary is not, so it stays text.
		expect(files_search_query_to_plans(parse_one("frontmatter.count:0x10"))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.count", value: "0x10" },
			{ op: "eq", fieldPath: "frontmatter.count", value: 16 },
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.count:0o17"))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.count", value: "0o17" },
			{ op: "eq", fieldPath: "frontmatter.count", value: 15 },
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.count:0b101"))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.count", value: "0b101" },
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.count:>0x10"))).toEqual([
			{ op: "range", fieldPath: "frontmatter.count", valueKind: "number", gt: 16 },
		]);
		expect(parse_one("metadata.weight:>.5").problem).toBeNull();
	});

	test("a date without a time keeps the whole day inside a range", () => {
		expect(files_search_query_to_plans(parse_one("frontmatter.due:<=2026-09-30"))).toEqual([
			{ op: "range", fieldPath: "frontmatter.due", valueKind: "maybe_date", lt: Date.UTC(2026, 9, 1) },
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.due:>2026-09-04"))).toEqual([
			{ op: "range", fieldPath: "frontmatter.due", valueKind: "maybe_date", gte: Date.UTC(2026, 8, 5) },
		]);
		// `>=` and `<` need no widening: the day start is already the bound.
		expect(files_search_query_to_plans(parse_one("frontmatter.due:>=2026-09-04"))).toEqual([
			{ op: "range", fieldPath: "frontmatter.due", valueKind: "maybe_date", gte: Date.UTC(2026, 8, 4) },
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.due:<2026-09-04"))).toEqual([
			{ op: "range", fieldPath: "frontmatter.due", valueKind: "maybe_date", lt: Date.UTC(2026, 8, 4) },
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.due:>2026-09-04T10:00:00Z"))).toEqual([
			{ op: "range", fieldPath: "frontmatter.due", valueKind: "maybe_date", gt: Date.UTC(2026, 8, 4, 10) },
		]);
	});

	test("an impossible calendar date is a string only", () => {
		expect(files_search_query_to_plans(parse_one("frontmatter.reported:2026-02-31"))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.reported", value: "2026-02-31" },
		]);
	});

	test("a date with a time asks for that instant too", () => {
		expect(files_search_query_to_plans(parse_one("frontmatter.due:2026-09-04T10:00Z"))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.due", value: "2026-09-04T10:00Z" },
			{
				op: "range",
				fieldPath: "frontmatter.due",
				valueKind: "maybe_date",
				gte: Date.UTC(2026, 8, 4, 10),
				lte: Date.UTC(2026, 8, 4, 10),
			},
		]);
		expect(files_search_query_to_plans(parse_one('frontmatter.due:"2026-09-04T10:00Z"'))).toEqual([
			{ op: "eq", fieldPath: "frontmatter.due", value: "2026-09-04T10:00Z" },
		]);
		expect(files_search_query_to_plans(parse_one("metadata.due:2026-09-04T10:00Z"))).toHaveLength(2);
	});

	test("builds exists, prefix and range plans", () => {
		expect(files_search_query_to_plans(parse_one("metadata.status:*"))).toEqual([
			{ op: "exists", fieldPath: "metadata.status" },
		]);
		expect(files_search_query_to_plans(parse_one("metadata.title:Recall*"))).toEqual([
			{ op: "prefix", fieldPath: "metadata.title", value: "Recall" },
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.priority:>=2"))).toEqual([
			{ op: "range", fieldPath: "frontmatter.priority", valueKind: "number", gte: 2 },
		]);
		expect(files_search_query_to_plans(parse_one("frontmatter.due:<2026-10-01"))).toEqual([
			{ op: "range", fieldPath: "frontmatter.due", valueKind: "maybe_date", lt: Date.UTC(2026, 9, 1) },
		]);
	});

	test("a number or date literal gives two plans", () => {
		const plans = files_search_query_to_plans(parse_one("metadata.priority:3"));
		expect(plans.map((plan) => plan.fieldPath)).toEqual(["metadata.priority", "metadata.priority"]);
		expect(files_search_query_to_plans(parse_one("metadata.reported:2026-09-04"))).toHaveLength(2);
	});

	test("an invalid filter and a file filter give no plans", () => {
		expect(files_search_query_to_plans(parse_one("metadata.priority:>high"))).toEqual([]);
		expect(files_search_query_to_plans(parse_one("file.path:/tasks"))).toEqual([]);
	});
});

describe("search_content_snippet", () => {
	test("never starts or ends on half of an emoji", () => {
		// The "a" puts the start of the window inside an emoji.
		const snippet = search_content_snippet(`a${"🍏".repeat(40)} needle ${"🍏".repeat(80)}`, "needle");
		expect(snippet).toContain("needle");
		expect(snippet.isWellFormed(), "The snippet start holds no half emoji").toBe(true);
		// The "x" puts the end of the window inside an emoji.
		const head = search_content_snippet(`x${"🍏".repeat(100)}`, "x");
		expect(head.isWellFormed(), "The snippet end holds no half emoji").toBe(true);
	});
});

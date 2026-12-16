import { MDocument } from "@mastra/rag";
import { getSchema } from "@tiptap/core";
import { DOMParser as ProseMirrorDOMParser } from "@tiptap/pm/model";
import { DOMParser as LinkedomDOMParser, Element as LinkedomElement } from "linkedom/worker";
import { describe, expect, test, vi } from "vitest";
import {
	files_chunk_has_bitmask_flag,
	files_chunk_BITMASK_FLAGS,
	files_chunk_markdown,
} from "./files-markdown-chunking-mastra.ts";
import {
	files_get_tiptap_shared_extensions,
	files_tiptap_markdown_list_to_plain_text,
	files_tiptap_markdown_to_plain_text,
} from "../shared/files-tiptap.ts";

describe("files_chunk_markdown", () => {
	test("keeps private text out of an invalid chunk offset error", async () => {
		const text = "private draft fixture";
		const docs = MDocument.fromMarkdown(text, { startIndex: -1 }).getDocs();
		const chunk = vi.spyOn(MDocument.prototype, "chunk").mockResolvedValueOnce(docs);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const result = files_chunk_markdown(text);
			await expect(result).rejects.toThrow("Failed to resolve chunk start index");
			expect(log).toHaveBeenCalled();
			expect(JSON.stringify(log.mock.calls), "the diagnostic must omit the draft text").not.toContain(text);
			await expect(result).rejects.not.toThrow(text);
		} finally {
			chunk.mockRestore();
			log.mockRestore();
		}
	});

	test("packs adjacent Markdown fragments within the search chunk size", async () => {
		const source = ["# A", "# B", "```", "a".repeat(1200), "```", "# C", "tail"].join("\n");
		const result = await files_chunk_markdown(source);
		if (result._nay) throw new Error("Expected Markdown search chunks");
		const chunks = result._yay;
		expect(chunks.map((chunk) => chunk.textChunk).join("")).toBe(source);
		for (const [index, chunk] of chunks.entries()) {
			expect(chunk.endIndex - chunk.startIndex).toBeLessThanOrEqual(1200);
			expect(chunk.chunkIndex).toBe(index);
			if (index > 0) {
				expect(chunk.startIndex).toBe(chunks[index - 1]!.endIndex);
				expect(chunk.endIndex - chunks[index - 1]!.startIndex).toBeGreaterThan(1200);
			}
		}
	});

	test("builds chunk metadata and flags", async () => {
		const markdownContent = [
			"# Page title",
			"",
			"Intro paragraph with searchable text.",
			"Read [docs link](https://example.com/docs) for details.",
			"",
			"```ts",
			'const veryLongLine001 = "alpha alpha alpha alpha alpha alpha alpha alpha";',
			'const veryLongLine002 = "beta beta beta beta beta beta beta beta";',
			'const veryLongLine003 = "gamma gamma gamma gamma gamma gamma gamma";',
			'const veryLongLine004 = "delta delta delta delta delta delta delta";',
			"```",
			"",
			"| Name | Value |",
			"| --- | --- |",
			"| one | 1 |",
			"| two | 2 |",
			"",
			"Tail paragraph.",
		].join("\n");

		const chunks = await files_chunk_markdown(markdownContent, {
			maxChunkSize: 140,
		});
		if (chunks._nay) {
			throw new Error("Expected markdown chunking to succeed", {
				cause: chunks._nay,
			});
		}

		expect(chunks._yay.length).toBeGreaterThan(1);

		expect(chunks._yay.map((chunk) => chunk.chunkIndex)).toEqual(chunks._yay.map((_, index) => index));

		for (const chunk of chunks._yay) {
			expect(chunk.startIndex).toBeGreaterThanOrEqual(0);
			expect(chunk.endIndex).toBeGreaterThan(chunk.startIndex);
			expect(markdownContent.slice(chunk.startIndex, chunk.endIndex)).toBe(chunk.textChunk);
			expect(chunk.lineStart).toBeGreaterThanOrEqual(1);
			expect(chunk.lineEnd).toBeGreaterThanOrEqual(chunk.lineStart);
			expect(chunk.plainTextChunk).not.toContain("```");
		}

		expect(chunks._yay.some((chunk) => chunk.plainTextChunk.includes("docs link"))).toBe(true);
		expect(chunks._yay.some((chunk) => chunk.plainTextChunk.includes("Name"))).toBe(true);
		expect(chunks._yay.some((chunk) => chunk.plainTextChunk.includes("one"))).toBe(true);
		expect(chunks._yay.some((chunk) => chunk.plainTextChunk.includes("const veryLongLine001"))).toBe(true);
		expect(chunks._yay.some((chunk) => chunk.plainTextChunk.includes("https://example.com/docs"))).toBe(false);

		expect(
			chunks._yay.some((chunk) => files_chunk_has_bitmask_flag(chunk.chunkFlags, files_chunk_BITMASK_FLAGS.isCode)),
		).toBe(true);
		expect(
			chunks._yay.some((chunk) => files_chunk_has_bitmask_flag(chunk.chunkFlags, files_chunk_BITMASK_FLAGS.isTable)),
		).toBe(true);
		expect(
			chunks._yay.some(
				(chunk) =>
					files_chunk_has_bitmask_flag(chunk.chunkFlags, files_chunk_BITMASK_FLAGS.isCode) &&
					(files_chunk_has_bitmask_flag(chunk.chunkFlags, files_chunk_BITMASK_FLAGS.hasMoreFragmentContentAbove) ||
						files_chunk_has_bitmask_flag(chunk.chunkFlags, files_chunk_BITMASK_FLAGS.hasMoreFragmentContentBelow)),
			),
		).toBe(true);
	});

	test("chunks reconstruct the source exactly and tile it contiguously", async () => {
		// The chunk-backed reader (convex/files_nodes.ts read_committed_file_chunks_line_range) relies
		// on chunks being verbatim source substrings that tile the document with no gaps, so merging
		// the chunks overlapping a line range reproduces that portion exactly. Guard that invariant.
		const sections = Array.from(
			{ length: 12 },
			(_, i) =>
				`## Section ${i + 1}\n\nParagraph ${i + 1} with searchable words alpha-${i} beta gamma delta epsilon zeta.\n\n` +
				"```ts\n" +
				`const value${i} = "x".repeat(${i});\n` +
				"```",
		);
		const markdownContent = `# Title\n\n${sections.join("\n\n")}\n\n| a | b |\n| - | - |\n| 1 | 2 |\n`;

		const chunks = await files_chunk_markdown(markdownContent, { maxChunkSize: 120 });
		if (chunks._nay) {
			throw new Error("Expected markdown chunking to succeed", { cause: chunks._nay });
		}

		expect(chunks._yay.length).toBeGreaterThan(3);
		// Verbatim: every chunk is the exact source slice at its recorded offsets.
		for (const chunk of chunks._yay) {
			expect(markdownContent.slice(chunk.startIndex, chunk.endIndex)).toBe(chunk.textChunk);
		}
		// Contiguous: each chunk starts exactly where the previous ended (no dropped bytes).
		for (let i = 1; i < chunks._yay.length; i++) {
			expect(chunks._yay[i]!.startIndex).toBe(chunks._yay[i - 1]!.endIndex);
		}
		// Concatenating all chunk text reproduces the whole document.
		expect(chunks._yay.map((chunk) => chunk.textChunk).join("")).toBe(markdownContent);
	});

	test("returns empty chunks for empty markdown", async () => {
		const chunks = await files_chunk_markdown("");
		if (chunks._nay) {
			throw new Error("Expected markdown chunking to succeed for empty markdown", {
				cause: chunks._nay,
			});
		}

		expect(chunks._yay).toEqual([]);
	});

	test("records source indexes for chunks split within one long line", async () => {
		const markdownContent = "x".repeat(1500);

		const chunks = await files_chunk_markdown(markdownContent, {
			maxChunkSize: 1200,
		});
		if (chunks._nay) {
			throw new Error("Expected markdown chunking to succeed for a long single line", {
				cause: chunks._nay,
			});
		}

		expect(
			chunks._yay.map((chunk) => ({
				startIndex: chunk.startIndex,
				endIndex: chunk.endIndex,
				length: chunk.textChunk.length,
			})),
		).toEqual([
			{ startIndex: 0, endIndex: 1200, length: 1200 },
			{ startIndex: 1200, endIndex: 1500, length: 300 },
		]);
		expect(chunks._yay.every((chunk) => chunk.lineStart === 1 && chunk.lineEnd === 1)).toBe(true);
	});

	test("never cuts an emoji in half inside one long word", async () => {
		// Convex refuses to store half of a surrogate pair. The odd start puts the 1200-unit cut
		// inside an emoji.
		const markdownContent = `---\nkey: 00${"🍏".repeat(2047)}\n---\n`;

		const chunks = await files_chunk_markdown(markdownContent);
		if (chunks._nay) throw new Error("Expected markdown chunking to succeed", { cause: chunks._nay });

		expect(chunks._yay.length).toBeGreaterThan(1);
		expect(
			chunks._yay.filter((chunk) => !chunk.textChunk.isWellFormed() || !chunk.plainTextChunk.isWellFormed()),
			"No chunk holds a lone surrogate",
		).toEqual([]);
		expect(chunks._yay.map((chunk) => chunk.textChunk).join("")).toBe(markdownContent);
	});

	test("splits a phrase that straddles the size cut, and never overlaps to avoid it", async () => {
		// Documents the cost of `OVERLAP = 0`: an over-size section is cut at a hard character
		// offset, so a phrase sitting across the cut is in no single chunk. Overlap is not the fix —
		// `files_merge_contiguous_chunks` requires each chunk to start exactly where the last ended.
		// Search still finds this content; `bash.ts > finds content whose phrase spans a chunk
		// boundary` is the end-to-end guard for that.
		const phrase = "quarterly revenue reconciliation";
		const filler = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor ";
		const markdownContent = `# Report\n\n${filler.repeat(20).slice(0, 1190)}${phrase} tail words follow.\n`;

		const chunks = await files_chunk_markdown(markdownContent);
		if (chunks._nay) throw new Error("Expected markdown chunking to succeed", { cause: chunks._nay });

		expect(markdownContent).toContain(phrase);
		expect(chunks._yay.some((chunk) => chunk.textChunk.includes(phrase))).toBe(false);
		// Both halves survive, each in its own chunk, which is why per-chunk term search still hits.
		expect(chunks._yay.some((chunk) => chunk.textChunk.includes("quarterly"))).toBe(true);
		expect(chunks._yay.some((chunk) => chunk.textChunk.includes("revenue reconciliation"))).toBe(true);
		// No overlap: neighbours meet exactly, so merged reads reproduce the source without repeats.
		for (let i = 1; i < chunks._yay.length; i++) {
			expect(chunks._yay[i]!.startIndex).toBe(chunks._yay[i - 1]!.endIndex);
		}
	});

	test("handles consecutive blank lines (regression)", async () => {
		// Tiptap's markdown serializer can emit multiple blank lines (>=2) between blocks,
		// which produce adjacent separator matches in the chunker. Previously the 'start'
		// separatorPosition branch dropped the empty segment, yielding a chunk whose text
		// was no longer a substring of the source and a -1 startIndex downstream.
		const markdownContent = "# Welcome\n\nYou can start editing your document here.\n\n\n\ntest\n";

		const chunks = await files_chunk_markdown(markdownContent);
		if (chunks._nay) {
			throw new Error("Expected markdown chunking to succeed for consecutive blank lines", {
				cause: chunks._nay,
			});
		}

		expect(chunks._yay.length).toBeGreaterThan(0);
		for (const chunk of chunks._yay) {
			expect(markdownContent.slice(chunk.startIndex, chunk.endIndex)).toBe(chunk.textChunk);
			expect(chunk.lineStart).toBeGreaterThanOrEqual(1);
			expect(chunk.lineEnd).toBeGreaterThanOrEqual(chunk.lineStart);
		}
	});
});

describe("files_chunk_markdown_add_plain_text", () => {
	test("gives each chunk the same plain text as one editor per chunk", async () => {
		const markdownContent = [
			"---\ntitle: Notes\n---",
			"# Title 😀 中文",
			"Text with **bold**, _italic_, `code`, ~~strike~~, ==mark== and [a link](https://example.com).",
			"| Name | Value |\r\n| :--- | ---: |\r\n| one 😀 | `a \\| b` |\r\n| two | 한국어 |",
			"```ts\nconst x = 1;\n\n\nreturn '🇮🇹';\n```",
			"~~~\n| not | a | table |\n| --- | --- | --- |\n~~~",
			"    indented code\n    more code",
			"- item\n  - nested 👨‍👩‍👧\n- [ ] task\n- [x] done",
			"> quote\r> old Mac line ending",
			"hard break  \nnext\\\nafter",
			'<video src="bonobo-file://abc"></video>',
			"<div>raw <b>html</b></div>",
			"\n\n\n",
			"long line " + "word 中文 😀 ".repeat(40),
			// The odd start puts a cut next to an emoji's surrogate pair.
			"x" + "😀".repeat(100),
		].join("\n\n");
		const chunks = await files_chunk_markdown(markdownContent, { maxChunkSize: 60 });
		if (chunks._nay) throw new Error("Expected Markdown chunks", { cause: chunks._nay });
		expect(chunks._yay.length).toBeGreaterThan(20);
		expect(
			chunks._yay.map((chunk) => chunk.plainTextChunk),
			"The shared parser matches the editor that Save used before",
		).toEqual(chunks._yay.map((chunk) => files_tiptap_markdown_to_plain_text({ markdown: chunk.textChunk })._yay));
	});

	test("gives the same plain text as one editor per text for raw HTML details", () => {
		const markdownList = [
			"&nbsp; &amp; &lt; &gt; &quot; &#39; &#x1F600; &copy; &unknown;",
			"a b\tc‍d 👨‍👩‍👧",
			"line<br>two<br/>three",
			"before <!-- hidden --> after <!-- open",
			"<script>var a = '<b>';</script>\n\n<style>.x{}</style><template><p>in</p></template>text",
			"<details><summary>Title</summary>\n\nBody\n\n</details>",
			"<div><p>bad <b>nest</div></b> tail <i>open",
			"1 < 2 & 3 > 2 <",
			"<https://example.com/?q=1&r=2> Footnote[^1] $x$\n\n[^1]: note",
			'Has <span data-type="comment" data-lb-thread-id="th_1">a comment</span> and [a file](bonobo-file://k57a).',
		];
		const plainTexts = files_tiptap_markdown_list_to_plain_text({ markdownList });
		expect(plainTexts._yay, "One parser for many texts matches one editor per text").toEqual(
			markdownList.map((markdown) => files_tiptap_markdown_to_plain_text({ markdown })._yay),
		);
	});

	test("parses each distinct chunk once and gives repeated chunks the same plain text", async () => {
		// Mix emphasis into the inline code, so every distinct chunk needs the full parser.
		const step = "Run `make` then *`test`*, **`lint --fix`** and `ship` with _`--dry-run`_ `a` `b` `c`.";
		const markdownContent = [...Array.from({ length: 12 }, () => step), "Unique `tail` *end*."].join("\n\n");

		const parse = vi.spyOn(ProseMirrorDOMParser.prototype, "parse");
		const chunks = await files_chunk_markdown(markdownContent, { maxChunkSize: 100 });
		const parseCount = parse.mock.calls.length;
		parse.mockRestore();
		if (chunks._nay) throw new Error("Expected Markdown chunks", { cause: chunks._nay });

		const distinctTexts = new Set(chunks._yay.map((chunk) => chunk.textChunk));
		expect([chunks._yay.length, distinctTexts.size]).toEqual([13, 3]);
		expect(parseCount, "Only distinct chunk texts reach the parser").toBe(distinctTexts.size);

		// Repeated texts keep their own offsets and lines, and get the plain text of one editor per chunk.
		const repeated = chunks._yay.filter((chunk) => chunk.textChunk === chunks._yay[1]!.textChunk);
		expect(repeated.length).toBe(11);
		expect(new Set(repeated.map((chunk) => chunk.startIndex)).size).toBe(repeated.length);
		expect(new Set(repeated.map((chunk) => chunk.lineStart)).size).toBe(repeated.length);
		expect(chunks._yay.map((chunk) => chunk.plainTextChunk)).toEqual(
			chunks._yay.map((chunk) => files_tiptap_markdown_to_plain_text({ markdown: chunk.textChunk })._yay),
		);
	});

	test("matches schema tags without the Linkedom selector engine and builds the same document", () => {
		const markdownList = [
			"- [ ] task\n- [x] done\n  - [ ] nested\n- plain item\n\n1. ordered",
			"- bullet\n- list",
			'<ul data-type="taskList"><li data-type="TASKITEM">wrong case</li></ul>',
			'<p data-type="taskList">data-type on another tag</p><div data-type="detailsContent">bare content</div>',
			"<details><summary>Title</summary>\n\nBody\n\n</details>",
			'<a>no href</a> <A HREF="https://example.com">upper case</A> <image src="x.png"> ![img](https://example.com/y.png)',
			'<video src="bonobo-file://abc"></video>',
			'<span data-html-entity="&amp;copy;">©</span> &copy; \\* <span data-markdown-escape>e</span>',
			'Has <span data-type="comment" data-lb-thread-id="th_1">a comment</span> and [a file](bonobo-file://k57a).',
			"---\ntitle: Notes\n---\n\n# H1\n\n###### H6 <!-- hidden -->\n\n<div>raw <b>html</b></div>",
			"Footnote[^1]\n\n[^1]: note",
			"| a | b |\n| --- | --- |\n| `c` | ==d== |",
			"**b** _i_ ~~s~~ <u>u</u> <sub>x</sub> <sup>y</sup> <kbd>k</kbd> <del>d</del> <strike>t</strike>  \nbreak\n\n---\n\n> quote",
		];

		const nativeMatches = vi.spyOn(LinkedomElement.prototype as Element, "matches");
		const parse = vi.spyOn(ProseMirrorDOMParser.prototype, "parse");
		const plainTexts = files_tiptap_markdown_list_to_plain_text({ markdownList });
		const nativeMatchCount = nativeMatches.mock.calls.filter(
			([selector]) => selector === "p" || selector === "a[href]" || selector === 'ul[data-type="taskList"]',
		).length;
		const prototypeMatches = LinkedomElement.prototype.matches;
		const parsedBodies = parse.mock.calls.map(([body]) => (body as HTMLElement).innerHTML);
		const parsedDocs = parse.mock.results.map((result) => result.value.toJSON());
		nativeMatches.mockRestore();
		parse.mockRestore();

		expect(nativeMatchCount, "Simple schema selectors bypass native matching").toBe(0);
		expect(prototypeMatches, "Only the parsed elements get the matcher").toBe(nativeMatches);

		// Parse the same HTML with Linkedom's own matches() to get the document of the full selector engine.
		const parser = ProseMirrorDOMParser.fromSchema(getSchema(Object.values(files_get_tiptap_shared_extensions())));
		expect(parsedDocs).toEqual(
			parsedBodies.map((html) => {
				const body = new LinkedomDOMParser().parseFromString(
					`<!DOCTYPE html><html><body>${html}</body></html>`,
					"text/html",
				).body as unknown as HTMLElement;
				return parser.parse(body, { preserveWhitespace: "full" }).toJSON();
			}),
		);
		expect(plainTexts._yay).toEqual(
			markdownList.map((markdown) => files_tiptap_markdown_to_plain_text({ markdown })._yay),
		);
	});

	test("reads simple paragraphs and inline code without a DOM", () => {
		const simpleList = [
			"",
			"Plain words.",
			"Use `a` and `a`, then `b`, `<i>` and `a`.",
			"First paragraph.\n\nSecond `x`   with  spaces\tand a tab.\nSoft break.",
			"1 < 2 > 0 & \"double\" 'single' `& < > \" '`",
			"Windows\r\nline\r\n\r\nendings `c`",
		];
		const fallbackList = [
			"Some **bold** `code`.",
			"hard break  \nnext",
			"&copy; and&nbsp;space",
			"# Heading",
			"```\nblock\n```",
			"<span>raw</span> text",
			"- item",
		];
		// Keep the indexed text when a soft break sits between two code spans.
		const markdownList = [...simpleList, ...fallbackList, "`a`\n`b`"];

		const domParse = vi.spyOn(LinkedomDOMParser.prototype, "parseFromString");
		const plainTexts = files_tiptap_markdown_list_to_plain_text({ markdownList });
		const domParseCount = domParse.mock.calls.length;
		domParse.mockRestore();

		expect(domParseCount, "Only markup beyond paragraphs and inline code needs a DOM").toBe(fallbackList.length);
		expect(plainTexts._yay).toEqual([
			...[...simpleList, ...fallbackList].map((markdown) => files_tiptap_markdown_to_plain_text({ markdown })._yay),
			"ab",
		]);
	});
});

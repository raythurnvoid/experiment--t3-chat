---
name: files-editable-text
description: Spec for editable text files and their Yjs shape system — the content type policy, the stored `textKind`, the read-side shape guards, the write doors, the collaborative/non-collaborative flag and its two toggles, the size limits, the four durable refusal markers, and the operator repair path. Use when changing the content type helpers or editor maps in `packages/app/shared/files.ts`, the shape guards or update scans in `packages/app/shared/files-yjs.ts` / `files-tiptap.ts`, the Yjs write doors or materialization markers in `packages/app/convex/files_nodes.ts` / `files_nodes_content.ts`, the plain-text chunker, or upload text conversion in `packages/app/convex/r2.ts`.
---

# The Two Document Shapes

Every editable text file has a Yjs document in one of two shapes (`files_YjsRootKind` in `packages/app/shared/files.ts`):

- `rich_text`: the ProseMirror document Markdown files use. Root name: `default`.
- `plain_text`: a flat `Y.Text` document every other editable text file uses. Root name: `plain_text`.

The root names live in `files_YJS_DOC_KEYS` (`packages/app/shared/files.ts`). Markdown keeps the rich text editor. Every other editable text type opens in the Monaco "Code" editor.

Each Markdown editor gets its own Marked parser in the shared extension's `onBeforeCreate` hook (`packages/app/shared/files-tiptap.ts`). Tiptap adds tokenizers when it creates an editor. Reusing one parser adds those callbacks again for every editor and search chunk, which can make a valid text write exceed Convex's CPU limit. Standalone Markdown-to-HTML parsing keeps a separate parser and registers the shared Tiptap tokenizers once. Keep frontmatter, task lists, inline marks, and media parsing equal in both paths. Every custom Tiptap token needs a matching HTML renderer: `taskList` and `highlight` (`==text==`). Missing a renderer can make a file fail during search indexing, even when its full Markdown page parses.

The standalone parser gives each parse a new Marked lexer and its own tokenizer. Tiptap's list and
task tokenizers parse item text with that running lexer, so link definitions and open HTML state
never reach the next file. The vendored `MarkdownManager` carries this from upstream Tiptap
(75a912ae0). Before it, Tiptap kept one lexer for its whole life, and the text of a paragraph inside
a list item was lost. The vendored copy also changes two things for block tokenizers only:
- After the first line of a Tiptap ordered or task item, it puts back Marked's open-link flag. So an
  unclosed `<a>` there does not stop links in other paragraphs.
- It reads nested blocks as top-level blocks, like Marked's blockquote. So more lines of an ordered
  item inside a `-` item become a paragraph.

The inline highlight tokenizer (`==`) keeps Marked's normal order, so a close tag inside it still counts.
A plain `-` item or a paragraph still carries an unclosed `<a>` forward, as in Marked.

Marked stops escaping text after an unclosed `<code>`, `<kbd>`, `<pre>`, or `<script>`. Then a typed
`a<b` became a tag that took in the next link, and a shared page showed the file name. So the
standalone parser's `text` renderer always escapes text.

A tokenizer remembers the lexer that used it last, so a new lexer made to test a tokenizer's start gets
its own counting tokenizer. `files_parse_markdown_to_html` also takes an optional
`{ cache: false, workLimit, hiddenLinkText }`. Only the public link reader passes it (see "Public Link
Reader" below): it skips the module cache and stops a parse that needs too much work with `Markdown
needs too much work to parse`. Every other caller keeps the cache and has no work limit.
`hiddenLinkText` is the reader's `hidden_link_text`. The reader hides a link whose address holds a file
reference, a comment attribute, or `!%5B`. For such a link, the `link` renderer writes the returned text
instead of the link's label, and drops the link's title. Author-typed HTML can still take in a link's tag (a line `<div x="`, a no-break
space inside a tag). Then the address is lost, and without this the file name would show as plain text.

Every standalone parse runs through faster copies of some Marked and Tiptap steps in
`shared/files-tiptap.ts`. `PARAGRAPH_REGEX` is Marked's paragraph rule with a shorter table check.
`bound_tiptap_tokenizers` wraps Tiptap's list tokenizers with `cut_list_block`, and its highlight
`start` with `find_marker_starts`. These copies were tuned against Marked 17.0.6 and the
vendored Tiptap 3.32.0. The standalone parser skips Tiptap's extra table tokenizer and keeps Marked's
GFM table parser. Tiptap's pipe scan reads the whole remaining document at each line, outside our
work counter. The shared serializer already escapes pipes. Guards check the patterns they copy,
at module load and on the first parse, and throw `should_never_happen` when a new version changes
them. So re-check these copies on every Marked or Tiptap upgrade.

Rich text documents support GFM pipe tables and HTML tables. The shared extension set in `packages/app/shared/files-tiptap.ts` (`#region tables`) registers the four table nodes for both the browser and the server, so the two schemas stay identical. Cells accept any blocks (`block+`), so a cell can hold lists, headings, or code blocks.

A pipe table stays a pipe table while `table_fits_pipe` says yes: no merged cells, only paragraphs in cells, and no kept HTML parts or attributes. Each row and the divider line keep the spelling the file uses: padding, outer pipes, compact `|a|b|` rows, a short divider like `|-|` or `|:-|`. The Marked `table` renderer writes each line as `data-markdown-source` on its row and the divider as `data-markdown-divider` on the table. Save writes a row's line back while its cells give the same text (`table_line_cells` splits the line like Marked), and the divider while the columns and alignments are the same. An edited or new row uses the default style. Before, every save rewrote the whole table as `| a | b |` with a `| --- |` divider. The default style uses no column padding, reads alignment colons from the first row, escapes `\|` with the backslash run in front of a pipe doubled, writes `<br>` for newlines inside a cell, and writes an empty header row when the document's first row holds body cells. One special spelling: a code span in a cell that holds a backslash right before a pipe is written as an HTML `<code>` element with numeric character references (`&#92;`, `&#124;`), because the backtick form would grow its backslash run on every save. Any other table saves as an HTML table (`html_table_render`), so a merged cell or a list in a cell is never lost. Before, merged cells and extra blocks were flattened on the first save.

An HTML table is one `table` node. Marked splits a table with blank lines inside (the README style, with Markdown in a cell) into several tokens, so `html_merge_tokens` (a `processAllTokens` hook) joins them back into one `htmlTable` token, also inside lists and quotes. It pairs open and close tags like brackets, per tag name, and leaves crossing pairs split. A table nested inside a table stays split, because the table reader handles it. `html_table_to_editor_html` turns it into editor rows. Cell text, lists, and known inline tags work as usual, and unknown tags in a cell are hidden tags. A `<caption>`, `<colgroup>`, or comment between rows is kept, not shown: prosemirror-tables needs every table child to be a row, so these parts are stored as raw HTML on the next row (`htmlBefore`) or on the table (`htmlAfterRows`). Attributes the schema does not model (`class`, `style`, ...) are kept only on elements from an HTML table (`data-html-kept`), so a table pasted from a web page stays plain. Like HTML blocks, the table stores `htmlSource` and `htmlSourceContent` (`html_source_set_content`). While the content is unchanged, save writes the source exactly. After an edit, save writes one line per row with no blank lines, because a blank line would end the HTML block. Its cell writer `html_render_blocks` has one branch per block node type, and a test in `shared/files.test.ts` fails when the schema gets a new one. Known changes after an edit, with no lost content: indentation and whitespace are normalized, `<b>` becomes `<strong>`, a comment inside a cell becomes a hidden tag, and attributes on `<thead>`/`<tbody>`/`<tfoot>` and on blocks inside cells are dropped. The public parse keeps Marked's raw HTML for these tables.

A `<details>` block works like on GitHub: a toggle button opens and closes it, and its body reads Markdown. The shared set registers Tiptap's three details nodes (`#region details` in `shared/files-tiptap.ts`). `html_merge_tokens` joins a block split by blank lines into one `htmlDetails` token, and `html_details_to_editor_html` turns it into a summary and a body. Unknown tags in the summary are hidden tags. A block with no `<summary>` gets an empty one, because without it the DOM moves the body out of the block. The node stores `htmlSource`, `htmlSourceContent` and the open tag (`htmlOpenTag`). While the content is unchanged, save writes the source exactly. After an edit, save writes GitHub's layout (open tag, summary, blank line, body as Markdown, blank line, `</details>`) and keeps the open and summary tags. Inside a table cell the block saves on one line. Tiptap's `:::details` Markdown syntax is turned off (`bound_tiptap_tokenizers`), because GitHub shows that text as it is. Decisions and known limits, with no lost content:

- A block always starts closed, and opening it is not saved. `<details open>` stays in the file through `htmlOpenTag`. Tiptap's `open` attribute is not used, because its node view would close the block again on each edit.
- Tiptap's plugin that moves the caret out of a closed block reads the editor view, so only the browser editor has it (`extensions.ts`). The server and the headless parse leave it out.
- The toggle button is not editable and ProseMirror ignores its events, so Enter and Space press it. Before, Enter split the block at the caret.
- Line breaks in the summary show as spaces. After an edit, Markdown characters in a compact body are escaped (`*` becomes `&#42;`), and loose text in a compact body may read as Markdown. All are stable after one save.
- The public link page shows a details block as a native disclosure (see "Public Link Reader").

Footnotes keep their text. The editor cannot show them like GitHub does, so it shows them as source:

- A reference like `[^1]` is plain text. The writer keeps it as written (`escapeMarkdownSyntax` in the tiptap fork). Before `(`, `[` or `:` it stays escaped, because there it would start a link or a definition.
- A definition like `[^1]: The note.` is a `footnoteDefinition` block of source text, styled like a comment block but readable. Save writes its text back exactly, also after an edit inside it.
- One block takes the definition with its wrapped lines, the indented lines under it, and the definitions right after it, with or without blank lines between them. So a list of notes saves with no added blank lines.

Before, Marked read a one-word note as a link definition. Then `[^1]` became a link to that word, the definition line disappeared, and the indented lines became code. Known limits, with no lost content:

- Only definitions in the document's own block list become a block. A definition in a list or a quote still reads as Marked does, because the list writer drops the blank line before it. A one-word note there, like `> [^1]: note`, reads as a link definition and so becomes a block (see below).
- In a rich table cell, the block saves as a paragraph with the same text.
- The public link page shows a definition block as a code block with the same text.

Link definitions like `[x]: https://e.com "Title"` use the same block. Marked shows nothing for them, so before, save dropped every definition, and one that no link used was lost. The `footnoteDefinition` tokenizer takes them too, also in lists and quotes, and groups the ones right after each other. It registers each one in Marked's link list, like Marked does, so `[a][x]` still finds its address. The `def` renderer keeps a definition the tokenizer did not take. The public link page shows nothing for a block of link definitions only, like Marked. Known changes and limits, with no lost content:

- A reference link like `[a][x]`, `[x][]` or `[x]` saves as an inline link `[a](https://e.com)`. The definition stays.

Lists keep the marker the file uses: a `*` or `+` bullet, and a `)` after the number (`1)`). The `list` renderer in `configure_marked` writes it as `data-bullet` or `data-delimiter`, and the `taskList` renderer writes a task list's bullet as `data-bullet`. The fork's lists keep it as the `bullet` or `delimiter` attribute, and the list item writer uses it. Without a marker, save writes `-` and `1.`. A new list made in the editor has no marker. A checked task item keeps an upper-case `[X]`: the fork's task list reader keeps the mark as `checkedMark`, the `taskList` renderer writes `data-checked-mark="X"`, and save writes `X` while the item is checked. Before, save wrote `[x]`.

A list that numbers every item the same, like `1.` `1.` `1.`, keeps it. The `list` renderer adds `data-same-number`, the list gets `sameNumber: true`, and save writes the start number on every item. An empty item saves as its marker alone (`-`, `2.`). An empty numbered item like `2.` continues the list: `ORDERED_LIST_ITEM_LINE_REGEX` and the fork's ordered tokenizer accept it after the first item. Before, it ended the list, and the next item started a second list.

A list nested deeper than the item's text, like 4 spaces under `- `, keeps its indent. The `listitem` renderer adds `data-indent` with the indent counted from the item's marker, the item gets `indent`, and save indents the nested list by it. Save uses the normal indent when the kept one is narrower than the item's marker or would make a code block (4 or more spaces past the marker). Only a nested list takes it: a nested paragraph keeps its own extra spaces.

A wrapped line of an item's text, like `- a` then `    b`, keeps its own spaces too. Save writes it at the item's text column plus the spaces the paragraph kept, never at the nested list's kept indent (`indentMainContent` in `renderNestedMarkdownContent`). Both `nestedIndentFromRaw` and the `listitem` renderer read the kept indent from the nested list's first line, past the wrapped lines. A task item keeps wrapped lines in its text too (`isTextContinuation` in `parseIndentedBlocks`): a more-indented line that starts no block joins the item's paragraph. Before, each save moved a wrapped line, and a task item's wrapped line became a code block or a separate paragraph.

This keeps a save from rewriting every list in a file. It also keeps two lists apart: `- a`, a blank line, then `* b` is two lists, and writing both with `-` made them one list.

A numbered list can start at 0, like `0. a`. Read and write its `start` with `?? 1`, never `|| 1`, because `0 || 1` is 1. Before, such a list saved from `1.`.

A list keeps 2 to 4 spaces after each marker, like `-   a` or `1.  a`, in its `markerSpace` attribute. It keeps them only when every item with text on its marker line uses the same number. A list like `9.  a` then `10. b` lines up its text, so it saves with one space. Nested blocks then start where the text starts. An item whose text is on the line under its marker keeps the normal indent, because that text starts one column past the marker. 5 spaces would start an indented code block, so they are never kept. Task lists still save with one space.

A list item can start with another block, like `- # Title`, a fence, `- > quote`, `- <!-- c -->`, `- [x]: url` or `- - nested`. The list item node must start with a paragraph, so the `listitem` renderer puts an empty `<p></p>` first. Without it the editor moved the block out of the list, and `- # a` then `- b` became two lists. The renderer also adds `data-block-on-marker` when the block is on the marker line, the item gets `blockOnMarker`, and save writes the block back there while the empty paragraph is still empty. Once the user types in that paragraph, the block saves on its own line under it. The fork's numbered list reader starts the item with the block too (`splitItemContent`). Before, `1. # a` became the text `\# a`, and a fence there changed on every save. A paragraph right after the first block, like `- # a` then `  text`, keeps its place with or without a blank line (see the tight blocks below).

A list item can also put its text on the line under the marker, like `-` then `  a`. The `listitem` renderer adds `data-text-below-marker` when the marker is alone on its first line, the item gets `textBelowMarker`, and save writes the text under the marker while the first paragraph has text (`mainContentBelowPrefix` in `renderNestedMarkdownContent`). The fork's numbered list reader reads it from the item's source the same way. Before, save moved the text up to the marker line.

Lists also keep blank lines between their items. When a blank line comes after any item but the last, the renderer adds `data-loose`, the list gets `loose: true`, and save puts one blank line between every two items. A blank line inside an item does not count. `list_has_blank_line_between_items` reads only the end of each item's text, so it stays cheap in a long list.

An item also keeps blank lines between its own blocks, like before a code block. Marked adds a `space` token for such a line, the `listitem` renderer (and the `taskList` renderer for a task item) adds `data-loose`, the item gets `loose: true`, and save puts a blank line before each block in it but a list. A blank line inside a code block does not count. Before, save dropped the line, and `- a`, a blank line, then `  ---` came back as a `## a` heading on the next load, so the item was lost. Save also always puts a blank line before a `---` rule in an item, even one made in the editor.

Rules keep the style the file uses: `***`, `___`, `- - -`. The `hr` renderer writes it as `data-markdown-source`, and the fork's rule writes it back while it is still a rule. A rule made in the editor saves as `---`.

Code blocks keep how the file opened them: a `~~~` fence, a longer fence like 4 backticks, up to 3 spaces before the fence, a space before the language, or an indented block. Save writes a fence's spaces before both fence lines, and before each code line under a backtick fence, because Marked takes them off the code lines again only there (its `indentCodeCompensation`). A code line that had fewer spaces than the fence gets the fence's spaces. The `code` renderer writes it as `data-markdown-fence` (`indented` for an indented block), and the fork's code block keeps it in `markdownFence`. Save still makes the fence longer than any run of its character in the code. An indented block saves indented only at the top level or in a quote, with no language, no list just before it, and text on its first and last line. Otherwise it saves with a ``` fence, because the indented form would not read back as the same block.

Marked keeps only the first word of a fence's info string, the language. The `code` renderer keeps the rest, like ` title="a"` in ```` ```ts title="a" ````, as `data-markdown-meta`, and the code block keeps it in `markdownMeta`. Save writes it after the language, even a changed one. Without a language it is dropped, because it would read as the language. A backtick in it is dropped under a backtick fence, because that line would not open a fence. Before, a save dropped the rest of the info string.

Headings keep closing marks like `## a ##` and an underline like `===` or `-`. The `heading` renderer writes them as `data-markdown-closing` and `data-markdown-underline`, and the fork's heading keeps them in `markdownClosing` and `markdownUnderline`. An underline stays while the heading is level 1 or 2. A heading made in the editor saves with `#`. An empty heading saves as its `#` marks alone, like `##`, or with its closing marks, like `## ##`. Before, save dropped it. The spaces after the opening marks stay too, like `#   a` or `##` and a tab: the renderer writes them as `data-markdown-opening`, the heading keeps them in `markdownOpening`, and save writes them while the level is the same. Before, save wrote one space.

A block written right under the one before it, with no blank line, stays there: `# Title` then `text`, `Intro:` then a list, text then a fence. `markdown_mark_tight_blocks` (in the `processAllTokens` hook) marks such tokens at the top level and inside quotes and list items (task items keep theirs in `nestedTokens`), and `TightBlockParser` (from the `provideParser` hook) writes `data-markdown-tight` on the block's first tag. The shared `markdownTight` extension keeps it as the `markdownTight` attribute on each block node type, and a split does not copy it. The fork joins such a block with one newline while the two blocks still read the same as with a blank line between them (`readsAsTwoBlocks` in `MarkdownManager`). Otherwise it writes the blank line, so an edit never merges two blocks, like a heading turned into a paragraph above text. A quote joins its blocks the same way. Before, every save put a blank line between every two blocks. Known limits: a comment line followed by text, like `<!-- c -->` then `text`, is one HTML block for Marked, so it saves with a blank line.

Inside a list item, `renderNestedMarkdownContent` in the fork core writes a marked block with one newline. It has no `readsAsTwoBlocks`, so a marked paragraph stays tight only right under a heading, a rule or a fence, where it cannot join the block above. A marked block also skips the blank line that a loose item puts before its blocks. The `listitem` renderer writes text after a block as a paragraph, and that paragraph keeps the text's mark.

Quotes keep a `>` with no space after it, before text like `>a`, or before a nested quote like the email style `> a` then `>> b`. The `blockquote` renderer writes `data-markdown-text-marker=">"` when every text line of the quote has no space after its `>`, and `data-markdown-nested-marker=">"` when every line that starts a nested quote has none. A quote with no line of a kind keeps the default for it, and a quote that mixes both writes a space. The fork's quote keeps them in `markdownTextMarker` and `markdownNestedMarker`, and reads them from the source the same way. A line that starts with a space, like indented code, always gets `> `, because the reader drops the one space after `>`. Before, save wrote `> a` and `> > b`.

Known changes, with no lost content, all stable after one save:

- A list with blank lines between only some items gets one between all of them. Two blank lines become one.
- The blank line between an item's first line and a list inside it is dropped.
- Spaces before and after a rule are dropped.
- The indent before a top-level list is dropped.
- A lazy line in a list item, like `- a` then `b` with no indent, gets the item's indent: `  b`.
- An indented code block inside a list item saves with a ``` fence. A tab before an indented code line becomes 4 spaces.
- The indent before a heading's `#`, like `  # a`, is dropped.
- A tab after a list marker, like `-` and a tab then `a`, becomes one space: `- a`.
- Leading zeros in a list number are dropped: `00. a` then `01. b` saves as `0. a` then `1. b`.
- A task list writes one space after each marker: `-   [ ] a` saves as `- [ ] a`.
- Extra spaces after a quote's `>` before a list are dropped: `>   -   a` saves as `> -   a`.

HTML entities keep the spelling the file uses. The `text` renderer in `configure_marked` wraps each entity (`&copy;`, `&#169;`, `&nbsp;`, `&amp;`) in a span that `files_html_entity_mark` reads. The mark stores the source and the character it shows. Save writes the source back while the text under the mark is still that character. A typed or changed character saves as plain text. The same entity twice in a row, like `&nbsp;&nbsp;`, is one text node under one mark, and it also saves as written.

A raw `&`, `<` or `>` stays raw. Save escapes `&` only before `word;` or `#123;`, `<` only before a letter, `/`, `!`, `?` or an autolink, and `>` only at the start of a line (`\>`). Before, every save turned `R&D` into `R&amp;D`, `&copy;` into `©`, `&nbsp;` into a raw no-break space, and `a < b` into `a &lt; b`.

Known limits, with no lost content:

- Entities in a link address or an image's alt text are attributes, so save writes the decoded character.
- Typing between two merged identical entities (`&nbsp;|&nbsp;`) saves both as raw characters.
- A typed `&copy;` saves as `&amp;copy;`.

Backslash escapes keep the spelling the file uses too. The `text` renderer wraps each Marked escape (`\#`, `\*`, `\(`) in a span that `files_markdown_escape_mark` reads. Save writes the backslash back while the text under the mark is still ASCII punctuation. A typed or changed character saves as plain text. So `2026\-08\-30`, `\&copy;`, `a \| b` and MathJax's `\(a+b\)` save as written. Before, every save dropped these backslashes. The table writer keeps a `\` that already escapes the next character, so a `\|` in a cell does not get a second backslash.

Typed text gets a backslash only where it would read as Markdown (`escapeMarkdownSyntax` in the tiptap fork). So `snake_case`, `C:\Users`, `5 * 3` and `x == y` save as written. Before, save escaped every `_`, `*`, `~`, `\` and `=`. The rules:

- A `\` gets a backslash before ASCII punctuation, at a line end, and at the end of a text.
- A `*` or `~` run between two spaces stays bare. A `_` run between two spaces, or between two letters or digits, stays bare.
- A `=` run before a space or at the end of the block stays bare.
- `` ` ``, `[` and `]` always get a backslash, because they can pair with text far away.
- The characters next to another node or a mark edge count as unknown. A run next to one gets the backslash.

These rules see one text node at a time, so they still add escapes the paragraph does not need. So the fork's writer writes each paragraph and heading a second time, with `*`, `_`, `~`, `=`, `` ` ``, `[`, `]` and `<` bare, and lexes both with the same Marked. When both give the same tokens, save keeps the bare one. So `__dirname`, `**/*.ts`, `~/projects`, `[TODO] fix login` and `</3` save as written. A `[` that starts a text with a task box (`[ ]`, `[x]`) keeps its backslash in a bullet or task item, because there it would start a task item. A paragraph outside a list and a numbered item never start a task here, so `[ ] a` and `1. [ ] a` save as written. Other apps like GitHub show a checkbox for `1. [ ] a`, and a `\[` would remove it. The second pass also leaves a list or heading marker bare on a later line of a text, so `Version` then `2. x` saves as written: `2.` cannot start a list in the middle of a paragraph. A marker that can, like `1. x` or `- x`, fails the check and keeps its backslash. Inside a list, the check lexes both texts as an item of the nearest list (`1. ` in a numbered list, `- ` in the others), because there a later `2. x` line starts a nested list, so the backslash stays. On real notes the check adds no time we could measure. In a note where every paragraph needs escapes, a save takes about twice as long.

`++` is plain text, like on GitHub and in other Markdown apps. So `C++ and C++17` stays as written, and underline saves as `<u>`. A `==` highlight needs text right inside its markers, like `*` emphasis, so `a == b == c` stays plain text. A `#` run at the end of a `#` heading would read as its closing marks, so save escapes it: `## Issue \#`.

Line breaks keep the style the file uses: a backslash, two spaces, or a `<br>` tag. The hard break node stores it in `markdownSource`. A new break saves as a backslash, because editors often delete two trailing spaces. A break inside a `#` heading still saves as `<br>`. A soft line break (a plain newline) between two inline tags, like `*a*\n<u>b</u>` or `**a**\n![i](x)`, stays a newline. `files_tiptap_html_to_json` drops newlines between tags as HTML layout, so before, it dropped this one too and the two words joined.

Known limits, with no lost content:

- Typed text at the start of a line or next to a mark edge can get a backslash it does not need.
- `==` highlight text that holds a `=` does not read back as highlight. Tiptap's `==` rule allows no `=` inside. A `<mark>` tag from the file keeps it.
- Bold or italic text that starts or ends with punctuation right next to a letter (`a**;**b`) cannot be written with `*` and reads back as plain text. This was true before too.

Links keep any address scheme except `javascript:`, `vbscript:` and `data:` (`files_tiptap_link_is_allowed_uri` in `packages/app/shared/files-tiptap.ts`). Tiptap's own list keeps only a few schemes (`http`, `mailto`, ...), so a `bonobo-file://` or `obsidian://` link lost its address on the next save. Both browser lists and the shared set use this one check, so the browser and Convex keep the same links. The scheme must start the address with no tab, newline or control character inside it, so a hidden `java<tab>script:` is refused. The public link page keeps its own stricter rule: only checked `http(s)` links (see "Public Link Reader").

An auto link saves the way the file wrote it: a bare `https://e.com/a_b`, `www.e.com` or `me@e.com`, or an angle `<https://e.com>`. Before, every save rewrote it as `[https://e.com/a_b](https://e.com/a_b)` and escaped its `_` and `*`. The Marked `link` renderer marks these links with `data-markdown-autolink`, and the tiptap fork's link mark keeps it in `markdownAutolink` (`bare` or `angle`). Save writes the bare or angle form, with the text as written, only while the link text still gives the same address and is one text node. Once the user changes the text, or puts bold or a comment on part of it, save writes `[text](address)`, because the other mark's syntax inside a bare address would change the link. A link typed or pasted in the editor has no mark and saves as `[text](address)`, as before. Known limit: text typed right after a bare link with no space or punctuation reads back as part of the address.

A `[text](…)` link and an `![alt](…)` image keep how the file wrote the address and title: `'…'` or `(…)` around the title, `<…>` around the address, spaces inside the parentheses, escapes, and non-ASCII letters. The `link` and `image` renderers in `configure_marked` write `data-markdown-destination` with the source and the address and title it gave (`markdown_destination_attribute`; the address as Marked's HTML has it, so `a b` is `a%20b`). The fork's link and the image node keep it as `markdownDestination`, and save writes the source back while they still have that address and title. So an image that moves to a workspace file saves with its new address. It finds where the label ends by trying each `](`, because Marked unescapes `\[` and `\]` in the label text. A source with a line break is not kept. After the user edits the address or title, and for a link made in the editor, the title saves in `"…"`, with `\"` for a quote inside it. Before, a quote inside the title ended it, and the next read lost the link. Before this source keeping, every save wrote `'…'` and `(…)` titles as `"…"`, and an `<a b>` address as `a%20b`.

Bold, italic, strikethrough, code, highlight and HTML links save with the syntax the file used: `__x__`, `_x_`, `~x~`, or a bare `<b>`, `<strong>`, `<i>`, `<em>`, `<s>`, `<del>`, `<strike>`, `<code>` or `<mark>` tag (the tag name keeps its case, so `<B>` stays `<B>`), or an `<a href>` tag. Before, every save rewrote them as `**x**`, `*x*`, `~~x~~`, `` `x` ``, `==x==` and `[x](url)`. The Marked `strong`, `em` and `del` renderers mark the underscore and single `~` forms with `data-markdown-syntax`, and `html_shown_tag_to_editor_html` marks a bare tag the same way. The marks keep it in `markdownSyntax`: the tiptap fork's bold, italic, strike, code and link marks, and the app's highlight mark. The rules on save:

- A tag saves back as the tag. So `<mark>a=b</mark>` keeps its highlight, which `==a=b==` cannot.
- `<code>` saves back only while its text is plain: letters, digits, spaces and `.,;:()+-'"?#%/`, with no `://` or `www.`. Markdown still reads the text inside an HTML tag, so `<code>a*b</code>` would show italic. Otherwise save writes backticks.
- Underscores save back only while they still read as bold or italic: the text has no `_`, and no letter, digit or other node touches the run from outside. Otherwise save writes `*`, so typing `a` right after `_x_` saves `*x*a`.
- One `~` saves back only while the text has no `~`. Otherwise save writes `~~`.
- A link tag (`<a href="u" title="t">`) keeps its whole opening tag, with the file's quotes and attribute order. It saves back only while the link's address and title still match the tag. After the user edits the link, save writes `[text](u "t")`. A tag with `&` or with both quote marks keeps no syntax, because the attribute that carries it cannot hold the tag unchanged. It saves as `[text](u)`, as before.

Formatting made in the editor has no syntax and saves as before. Known limit, stable after one save: `**` inside `<b>` splits the tag (`<b>a **b** c</b>` saves as `<b>a</b> **b** <b>c</b>`), because both are one bold mark.

`<sub>`, `<sup>` and `<kbd>` are real marks (`subscript`, `superscript`, and `files_kbd_mark`). Markdown has no syntax for them, so save writes the same tags back, like `<u>` for underline. Before, the editor showed only the text inside and the next save dropped the tags. The public link page has the same three marks, so it shows them like the editor. Two known spelling changes, with no lost content, are stable after one save: a mark around a whole link moves inside the link (`<sup>[1](#n)</sup>` saves as `[<sup>1</sup>](#n)`), and a space at the edge of a mark moves outside it.

Inline code keeps the marks around it, like Markdown: `` [`x`](url) ``, `` **a `b` c** ``, `` *`x`* `` and `` <u>`x`</u> `` save as written. Tiptap's `code` mark excludes every other mark, so before, the link or bold was dropped on load and `` [`x`](url) `` saved as `` `x` ``. The shared set uses `Code.extend` with `excludes` set to `htmlEntity` and `markdownEscape`, because the code mark writes the text inside it itself, and to `code`, so Yjs keeps storing it as `code` and not as an overlapping `code--<hash>` mark. The browser editor uses the same code mark. The channels composer keeps Tiptap's own. Nothing can open inside a backtick span, so the fork's writer always opens code innermost. A mark that starts or ends inside a code span splits the span: bold on `b` in `` `abc` `` saves as `` `a`**`b`**`c` ``, which reads back the same. Known change, with no lost content: a `<code>` tag with a tag inside it saves split the same way (`<code>a<b>b</b>c</code>` saves as `<code>a</code><b><code>b</code></b><code>c</code>`). Before, the inner tag was lost.

A comment mark can overlap another comment, so Yjs stores it as `liveblocksCommentMark--<hash>`. The fork's `hashOfJSON` builds that hash with `btoa`. lib0's own base64 uses Node's `Buffer` outside a browser, and Convex has no `Buffer`. So before, every server write of Markdown with a comment span failed with HTTP 500, for example an API client that read a commented file and wrote it back.

An inline HTML tag that the editor cannot show (`<owner>`, `Array<T>`, `<Foo />`, `</div>`) and an inline HTML comment become a hidden `htmlTag` node (`files_html_tag_node`). The editor shows only the text around and inside the tag, and save writes the tag back exactly, so Code view, the agent and the API still see it. Before, the next rich save deleted these tags from the file. The `html` renderer in `configure_marked` does this at the Marked token level, because a DOM would read `<owner>` as an open tag around the rest of the line and would write the name in lowercase.

Tags the editor reads (`INLINE_HTML_SUPPORTED_TAGS`: formatting, `a`, `img`, `video`, `br`, `span`) show as formatting only when save writes them back without a loss (`html_inline_tag_is_modeled`). Each mark writes a fixed set of attributes: `<a>` keeps `href` and `title`, `<span>` keeps a `style` with only `color`, or the comment attributes, `<mark>` keeps a `style` with only `background-color`, and the other formatting tags keep none. A tag with any other attribute (`<span class>`, `<a target>`, `<kbd title>`) or a self-closing `<b/>` becomes a hidden tag, and its text shows as plain text. Its closing tag is hidden with it, and a closing tag with no opening tag is hidden too (`html_inline_tag_reader`, run per block by `html_hide_unmodeled_inline_tags` and per HTML block or table). Before, save dropped the attributes, and a typed `if a<b and c>d` read as a `<b>` tag and saved as `if a**d**`. This follows "Keep what worked": the file keeps every byte, and the editor shows the text without the look of that one tag. A bare shown formatting tag, like `<b>` or `<mark>`, saves as the same tag (see the mark syntax rules below).

An image from the file keeps the attributes the image node does not hold, like `height`, `class`, `width="50%"` or `align="left"`, in `htmlAttributes`, and then saves as a raw `<img>` tag. `html_shown_tag_to_editor_html` marks such an image with `data-html-kept`, so a pasted image does not keep a web page's classes.

A file's `<img>` tag also keeps how it was written: quotes, attribute order, upper case, `/>`, and the `<image>` spelling. `html_shown_tag_to_editor_html` writes the tag as `data-markdown-syntax`, like a link tag, and the image node keeps it in `markdownSyntax`. Save writes the tag back while its attributes equal the ones the image would write now (`html_tag_attributes_text` compares them in name order). After a resize, an alignment change, or a new address, save writes the image's own tag. Before, a plain `<img src alt>` saved as `![alt](src)`. A tag with `&` or with both quote marks keeps no syntax, as for links, so it saves as before.

The public parse (`hiddenLinkText` set) keeps the raw tags, because the public page must see a real `<script>`, form or SVG to remove it with its text. That page drops other unknown tags and comments itself.

A hidden tag and an image stay inside the marks around them: `**a <x> b**`, `**<a target>x</a>**` and a linked image `[![badge](x)](url)` save as written. Both nodes set the fork's `markdownOptions.staysInsideMarks`, because they write plain inline text. Before, the writer closed every mark before such a node and opened it again after it. So `**<a target>x</a>**` saved as `<a target>**x**</a>`, and a linked image lost its link. Yjs keeps the marks of an inline node too (see "Tiptap Fork" in the [editors skill](../files-editors/SKILL.md)). Other inline atoms, like a mention, still write outside marks.

HTML blocks follow the same rule (`html_block_to_editor_html`). A block that is one comment becomes an `htmlComment` node: a dim block of plain text that saves as `<!--text-->`. Any other block with a tag the editor cannot show (`<div>`, `<p align>`, `<center>`, `<section>`, `<h1 align>`, `<pre>`, a lone `<name>` line, an unclosed `<!-- note`) becomes an `htmlBlock` node. Its unknown tags are hidden tags, its text and known inline tags work as usual, and a leading `<p align>`, `<div align>` or `<center>` aligns it. A `<script>` or `<style>` block is one hidden tag, so its code never shows. `htmlSource` keeps the block's text, and `htmlSourceContent` keeps the content the parse made from it (`html_source_set_content`, run by `files_tiptap_markdown_to_json`). While the content is unchanged, save writes `htmlSource` exactly. After an edit, save writes the content as HTML (`html_render_inline`), never as Markdown, because CommonMark reads no Markdown inside an HTML block. That HTML can differ in layout (`<b>` becomes `<strong>`), but keeps every tag and text. The writer has one branch per inline node and mark type, and a test in `shared/files.test.ts` fails when the schema gets a new one. A block with only known tags (the `<img width>` line) stays plain inline content. Marked's HTML stays for an HTML table (see the tables rules above), and for `<pre data-frontmatter>`. Known changes, with no lost content: a comment block right above a paragraph gets a blank line after it, and an HTML block after a paragraph in a list item loses the blank line before it. Both are stable after one save.

# The Content Type Policy

`files_nodes.contentType` decides how a file opens, how it is edited, and how it is served. The name is only a hint, used once, when a file is created without an explicit type. All in `packages/app/shared/files.ts`:

- `files_parse_content_type` / `files_normalize_content_type`: parse and normalize a content type string; a bad one is refused with `files_INVALID_CONTENT_TYPE_MESSAGE`.
- `files_editable_text_content_type_of(contentType)`: the stored editable text type, or `null` when the type is not editable text. Editable text is Markdown, plain text, HTML, JSON, YAML, TOML, CSV, TSV, CSS, JavaScript, TypeScript, shell, SQL, and the other text types the app edits.
- `files_yjs_root_kind_of_content_type(contentType)`: `rich_text` for Markdown, `plain_text` for every other editable text type, `null` otherwise. `files_editable_text_shape_of` returns the shape and the normalized type together.
- `files_default_text_shape_for_name(name)`: the shape a create path uses when the caller gives no type: the name's hint (`.md` is Markdown, a known text extension is that type), else plain text. An unknown extension and an extensionless name make a plain text file. Nothing appends `.md`, and no name is refused for its extension.
- `files_guess_content_type_from_name(name)` and `files_resolve_upload_content_type`: an upload keeps the caller's valid type; without one, the name's hint, else `application/octet-stream`.
- `files_monaco_language_id_of_content_type(contentType)`: the Monaco language per stored type; unmapped types render as plain text.
- `files_get_signed_download_serving({ contentType, fileName })`: the response headers every signed R2 download must pin, from the stored type. The name only fills the disposition file name. Only the literal media set serves inline; everything else — editable text, `svg`, `html`, unknown — downloads as an attachment. A presigned R2 GET carries no nosniff and no CSP, so this pinned type plus the disposition is the whole defense against hostile bytes running on the shared R2 origin. The stored type is client input at upload time, and that is fine here: the inline set holds only types a browser never runs as a page.
- `files_lowercase_extension` in `packages/app/convex/files_nodes.ts` still stores the name's extension for search filters only: a leading-dot name like `.gitignore` and a trailing-dot name have no extension.

HTML uses canonical `text/html;charset=utf-8`, a `plain_text` Yjs shape, and Monaco's `html` language. `.html` and `.htm` are creation hints. The 900,000-byte text limit still applies. HTML is never parsed as rich text, and downloads always use an attachment disposition. Preview runs a text snapshot on the separate file-preview origin; it does not serve the file inline from Bonobo Senate or R2.

Adding HTML support does not convert old files. An older `.html` file stored as `text/plain` stays plain text, and an older HTML blob with `textKind: null` stays stored bytes. Copy and restore keep the saved shape. Completed uploads have `processingWorkId: null`, so a later upload event does not restart conversion. Fresh HTML uploads use the normal text conversion path. A later conversion feature needs an explicit data scope and user choice.

# The Stored `textKind`

`files_nodes.textKind` (`packages/app/convex/schema.ts`) stores the shape when the node is created. Null means the node is not editable text: folders, stored blobs, and read-only mounts have no Yjs document. There is no default. Never read null as `rich_text` — that would send non-text nodes into the Markdown chunker and frontmatter indexer. `files_node_has_editable_text_content` requires a file with a non-null asset and text kind. Live Yjs pointers are a separate check, so text remains editable while collaboration is off.

Plugin volumes use a real organization and a `plugins_volumes` id as the storage scope. SYSTEM content stays read-only and chunks as plain text. `files_nodes_db_insert_file_content_docs` refuses a volume scope before either editable mode. It creates no Yjs or pending docs. Media validation versions and upload events skip volumes. Volume assets are deleted inline; real-workspace deletion jobs never receive a volume id.

Committed chunk inserts run in groups of 100. A valid large plain-text file can have more than
1,000 chunks, so one Promise.all over the whole file would exceed Convex's concurrent I/O limit.
Chunk links and above/below flags still cover the whole file, including group boundaries.

Reads never re-derive the shape from the name. Every read, write, chunker dispatch, and guard passes `node.textKind` through directly, narrowed by the `files_node_has_editable_text_content` type guard. There is no accessor helper wrapping the field, so do not look for one.

The stored type and shape are set once, when the node is created. The agent's create and shell write doors, the public write routes, upload conversion in `r2.ts`, and the sidebar's upload prepare all resolve them there, from the caller's explicit type or the name's hint (`files_default_text_shape_for_name`, `files_guess_content_type_from_name`). The sidebar's New file button is the one door that picks no type: it creates a Markdown file with a default name (`create_text_node`), and the user renames it afterwards. After creation the stored fields are the answer. A rename keeps the content and the type: `notes.md` renamed to `notes.txt` is still a Markdown file that opens in the rich text editor, and `data.json` renamed to `data.yaml` still opens as JSON. There is no rename class rule and no name classifier for a stored node.

# Read-Side Shape Guards

`files_yjs_doc_check_text_addressable` in `packages/app/shared/files-yjs.ts` is the read-side backstop both dispatchers run as their first statement (`files_yjs_doc_get_text` / `_update_from_text` in `packages/app/shared/files-tiptap.ts`, which take a required `rootKind`).

The third dispatcher, `files_yjs_doc_create_from_text`, runs NO guard, on purpose. It builds the document itself, so at that moment there is no existing shape to check. That leaves the `rootKind` argument as the only protection on the create direction: a wrong value builds a wrongly shaped document, and nothing downstream can catch it. So check the `rootKind` a caller hands that function, and do not delete a caller-side shape check there as redundant with the guard — the guard does not run.

- `plain_text` — the parity check: `toString().length` must equal `length`. `toString()` concatenates only string content, while `length` also counts embeds and child types, so the line diff can address the text by offset exactly when the two agree. Parity does not catch a `Y.Map` named `plain_text` (parity holds, reads `""`); the byte doors close that case, so do not delete a door check because "the getter already checks".
- `rich_text` — a name test: refuse when the `plain_text` root is present and the `default` root is absent. The test MUST read `share.has()` before any accessor call, in both directions: an accessor registers the root it reads, so `getXmlFragment` first makes the test allow a vandalised document, and `getText` first makes it refuse an ordinary empty Markdown document.

Refusal messages are stable `Result` values (`File text is not addressable`, `File document does not match its rich text shape`). The guard logs nothing; each caller logs with the node id it holds.

# The Two Write Doors

Door 1 — `files_db_yjs_push_update` (`packages/app/convex/files_nodes.ts`) checks every client-pushed incremental update as its FIRST statements, above every write: zero-byte refusal (a stored zero-byte update breaks every later merge; the two-byte v1 no-op stays legal), the 930,000-byte wire cap, then `files_yjs_scan_client_update` (`packages/app/shared/files-yjs.ts`). For `plain_text` that scan is a whitelist over the decoded v1 structs: only `Y.Item`s, only `ContentString`/`ContentDeleted` content (no `ContentFormat`), and `parentSub` must be null — a map-slot item would land in the plain root's `_map`, which door 2 refuses forever, and an asymmetry between the doors is a permanent brick. For `rich_text` the scan applies the update to a throwaway doc and refuses when it creates the `plain_text` root. V2-encoded and malformed updates are refused for both shapes. Only after the checks does the reserve gate bump the sequence and insert the update doc.

Door 2 — the pending-state seal (`packages/app/convex/files_pending_updates.ts`) checks every whole document state a client stages: non-empty, at most 4 MiB, v1 encoding, then the per-`rootKind` shape rule. The plain branch runs the parity check AND requires the plain root's `_map.size === 0` (`files_yjs_doc_plain_text_root_map_size`) — this is the root-map-size rule that closes the `Y.Map` hole parity cannot see. A whole state legitimately carries content an incremental plain diff never should, so door 1's content whitelist must not run on door 2's input.

# Collaborative And Non-Collaborative Files

Every editable text file is collaborative by default. `files_nodes.collaborationEnabled` (`packages/app/convex/schema.ts`) is required: true for shared editing, false for whole-text saves, and null for folders, stored blobs, and read-only mounts. Node fields always exist; values that do not apply are null. Published `nonCollaborative` request options keep their names and are translated at their write boundaries. Snapshots use the positive boolean `collaborationEnabled`; stored-byte snapshots use false.

- Collaborative: the file has a Yjs document. Several people type at once, the edits merge, and comments stay anchored inside the document. The two Yjs doors above are its only content-write doors.
- Non-collaborative: the file has NO Yjs document. No snapshot doc, no sequence doc, no update log, no materialization. Only the committed chunks, the content asset, and the version history exist. The file is still editable: a save replaces the whole text. Last write wins, even when the tab read older text. The previous saves stay in version history.

`textKind` stays set on a non-collaborative file. It still decides Markdown versus plain text for the chunker and the editor choice, and turning collaboration back on needs it to rebuild the right document shape.

On a file with collaboration off, a member Save keeps existing proposal branches. Their old base asset makes them stale. Review and the next agent edit or shell write prepare them on current text; the agent needs no owner to open Review. Preparation merges accepted and proposed text separately. Changed proposal lines win overlap while unrelated saved text survives. Preparation changes only the proposal, never the saved file. Failed preparation keeps the old branches for Copy, Retry, or Discard. See the pending-updates skill for the shared merge and race checks.

An agent Bash copy carries the source's content, content type, and document shape, whatever the destination's name says. A text copy over an existing text file keeps the destination's collaboration mode. A new copy, or a text copy over a stored file, inherits the source's mode. The destination keeps its id, permissions, custom metadata, and history. The copy is staged as a whole-file replacement (`files_pending_updates.pendingReplacement`, see `../files-agent-pending-updates/SKILL.md`) and reviewed as a whole; the replaced content stays in history with its own type. Every destination gets a pending copy, whatever its collaboration mode. Text is normalized once (one leading BOM removed, line endings to LF). A plain text source stays byte-exact after that, and a Markdown source is re-serialized by the rich text document it builds. `mv -f` is not a copy: it is a structural replace-move that keeps the source's identity and moves the occupant to Trash when accepted.

Human clipboard Copy creates saved files through `files_transfer` and `files_nodes_content`.
Each file pins its saved source version and metadata before reading bytes. Saved Yjs edits are
included only through that version's sequence. Retries never switch to later content or metadata.
The new file keeps the source's content type, text shape, collaboration mode, and custom metadata.
It gets new content, asset, and version docs, plus new Yjs docs when collaboration is on.
Once the independent content and Yjs assets are sealed, retries reuse those same assets. Missing
source bytes before sealing fail the copy. Publishing hands asset ownership to the saved file in
the same mutation as its content, version, billing event, and receipt.
It has no pending proposal. Comment marks, threads, and old history are not copied.
See [Files transfer runs](../files-explorer-tree/references/transfer.md#copied-content).

A version restore brings back the version's type and shape. An existing text file keeps its current collaboration mode; a stored file restored to text uses the version's mode. `restore_snapshot_r2` writes a version with the live document's shape into that document; other versions go through `finalize_snapshot_restore_replacement`. Both paths check the current `yjsLastSequenceId` and its `lastSequence` counter when restoring a live Yjs file. An edit that reaches the document while the restore runs refuses it with `This file changed while the snapshot was being restored. Try again.`, the same rule as the pending-copy accept. A refused same-shape restore hands both uploaded version assets to the deletion ledger; an unused trusted update stage expires through its normal sweep.

The live restore saves text serialized from the restored Yjs document. Rich text parsing can change Markdown saved while collaboration was off. This keeps committed text, downloads, and Yjs equal, even when the restore produces no Yjs update. The historical version keeps its original bytes.

Every Restore preserves all owners' content proposals, including a same-shape live Restore and a replacement that changes type or shape. It advances the saved node's `pendingContentVersion` without changing other owners' proposal ids, revisions, branch states, timestamps, or expiry. A same-shape Restore advances it even when no Yjs packet is needed. Each family keeps its source format in `content.rootKind` until preparation rebuilds it in the current shape. Review shows the proposal against restored text, including later saved edits. Later accepted text wins overlap. A restore to stored bytes also retains text proposals; applying them to a stored-byte file is not implemented, and its conversion rule remains undecided.

Restore may write its exact saved file's content while Move holds it. It keeps access, write-policy,
version and lineage checks, and grants no permission for structural or proposal changes. A plain Move
of this file keeps the restored content. If this file is an unpublished Move's replacement destination,
Restore stops that Move so its old replacement consent cannot discard the restored text.
A successful Restore aborts only the affected unpublished Review group
with `needs_review`; independent groups continue. Failed Restore and staging alone leave Review
unchanged. Published cleanup keeps the current head and retained drafts. Ordinary edits keep their
reservation checks. See the pending-updates skill for the shared Move and Review rules.

Pending whole-file Copy and Restore share `db_install_file_content_replacement` in `files_nodes_content.ts`. Both preserve other owners' drafts and advance the saved file version. Copy still checks the exact saved target's Move reservation; only Restore gets the content permission above. Neither scans draft owners. When the live document has edits past its snapshot, the action keeps its latest text as a version first. Otherwise the helper uses `files_snapshots.by_asset` to add the old asset to history only if this file has no version doc for it. Replacing an existing collaborative text file with stored content refuses with `Turn collaboration off in Properties before replacing this text file with stored content.` The member must use the OFF warning and acknowledgement first. A new private copy captures its source type before its first Save.

Every version doc requires its saved `contentType`, `yjsRootKind` (rich text, plain text, or null), and boolean `collaborationEnabled`. Text keeps its saved shape and mode. Stored bytes use null shape and false collaboration, even with a text-like content type. A stored restore copies the original bytes without text parsing and gives the node null text and collaboration settings. Later node changes do not rewrite old versions. Restore and download use the saved content type; URL signing does not fetch the snapshot body.

Two predicates in `packages/app/shared/files.ts` ask the two different questions, and picking the wrong one is the main bug risk in this area:

- `files_node_has_editable_text_content(node)` — kind `file`, has `assetId`, has `textKind`. True for BOTH modes. This is the "is this editable text" question: reads, the editor choice, and every not-a-stored-blob fork.
- `files_node_has_editable_yjs_state(node)` — the same three plus `yjsSnapshotId` and `yjsLastSequenceId`. True only for a collaborative file. This is the "does this have a Yjs document" question: the Yjs doors, materialization, the Yjs base of a pending proposal, and snapshot restore. Pending proposals themselves exist in both modes (see `../files-agent-pending-updates/SKILL.md`, "Files with collaboration turned off").

## The third write door

`replace_file_content` (`packages/app/convex/files_nodes_content.ts`) is the **member's** content-write door for a non-collaborative file. Its action uploads the new version to R2 and stages exact text through `files_content_saves.ts`. An agent write becomes a pending update instead. Its direct Accept uses `files_nodes_db_commit_text_replacement`; bulk Review has its own prepared content. A plugin uses `/api/v1/files/write`. These paths all request saved indexing after committing source.

- The action checks auth, credits and the existing text-byte limit. Frontmatter indexing runs later and cannot refuse Save because it needs many index docs.
- `files_content_saves.publish` checks membership, ACL `content.write`, write policies and credits again. It selects the complete source, stores the version and receipt, and emits the `file_save` billing event in one transaction.
- Saves carry a stable `requestId`. Success returns that ID and `contentRevision`. Last committed Save wins; replaying a completed request returns its receipt without another write or charge.
- The door refuses a collaborative file. That file's text lives in its Yjs document, and replacing the chunks under it would leave the two disagreeing.

## The two toggles

Both live in `packages/app/convex/files_nodes_content.ts`. Both need ACL `content.write` and must pass the current write policies, because changing the mode changes how the file is written. Both are rate-limited on `files_tree_write`. An authorized call on a file already in that mode succeeds and does nothing.

`set_file_non_collaborative` (mutation) turns collaboration OFF and is destructive:

- It needs `acknowledgeDropCollaborativeHistory: true`, checked before anything is read or written.
- It deletes the Yjs snapshot doc, the sequence doc, the whole update log, and the superseded Yjs snapshot object. Saved-sequence markers stay stored but read as absent because their file version no longer matches. File-channel comments stay. If their marks are lost, confirmed comments appear in Comments with their saved excerpt. The committed text, version history, file metadata, and every member's content proposals survive. The confirmation names the history and mark loss and asks the user to review proposals again before accepting them.
- It clears the three markers that describe the deleted document: `contentShapeMismatchAt`, `contentYjsStateTooLargeByteSize`, and `contentTooLargeByteSize`. The last one is set when the text INSIDE the document grew past the cap, so the committed text this toggle keeps is the older one that still fit, and leaving the marker would show a permanent "too large" banner on a file that is now small.
- It refuses a file that still has unmaterialized updates: "This file is still saving. Try again in a moment." The committed text only reaches the last materialized sequence, so deleting the log now would silently drop everything typed after it. A file carrying `contentShapeMismatchAt`, `contentYjsStateTooLargeByteSize`, or `contentTooLargeByteSize` is the exception: normal materialization cannot close that gap, so asking the user to wait would be a lie, and the toggle goes ahead.
- The mutation creates a `files_yjs_cleanup_tasks` doc in the same mutation that removes live pointers. Its `historyPending` flag owns bounded cleanup of old history. Every fresh-document final mutation checks that task and the remaining old history. It refuses while old docs remain; otherwise it retires history cleanup before publishing sequence zero. A late worker cannot delete fresh history. Asset cleanup continues separately and never blocks enabling once old history is gone.

`set_file_collaborative` (action) turns collaboration ON without deleting committed history. It reads the committed content object, builds one fresh compact document for the stored `textKind`, and commits the text that new document produces — not the text that went in, because building a rich document normalizes Markdown. It borrows the operator repair's split (the action PUTs, the mutation publishes) but is built on the CREATION path: the repair patches Yjs docs a file already has, and this file has none. Its preflight returns `canWrite` after checking the actor against the current write policies. This check happens before the two uploads. The publish mutation checks again because policies can change while the objects upload.

Turning collaboration on still checks `baseAssetId` in `finalize_file_collaboration_enable`. A save during the upload must refuse the mode change, or the new Yjs document could contain older text. This check is separate from last-write-wins saves.

Both toggles advance `pendingContentVersion` without touching other owners' drafts or saved-sequence markers. History repair does the same. Review or the next agent write prepares one owner's proposal on current text before content writes resume. Ordinary owner reads and searches keep showing the retained draft, using its own `content.rootKind` and current file access. They do not prepare or change its states. Saved-only reads keep showing saved content. Each draft base and marker must match the current selected file version before writing. Prepared writes carry the version from their input read and refuse a later reset. Restore and Copy use this same rule. Ordinary typing, Save, and materialization keep the version. See the pending-updates skill for merge and race checks.

`get_file_collaboration_cleanup_state({ membershipId, nodeId })` returns null when the node is unavailable and otherwise a boolean: true only while old history blocks enabling. Properties reads this authorized status and never sees task or sequence ids. An asset-only task does not show a cleanup warning. Recovery schedules outstanding task ids in bounded pages. Node and workspace deletion transfer each task's asset and late-PUT deadline to the R2 deletion ledger before removing its task or asset.

Every live writer carries the exact current `yjsLastSequenceId`. Materialization and marker workers also check that `lastSequence`, the reconstructed sequence, and the job's target sequence agree. Restore checks the id and counter it read; repair checks the id and target sequence, then derives the next `lineageGeneration` from the current sequence doc. Incremental reads also return the id, so a client never joins a snapshot from one lineage to update docs from another. Sequence numbers restart after a mode toggle, and repair rotates the exact last-sequence id even though it keeps the numeric target. The numbers alone do not identify a document lineage. Work from an older lineage must refuse or become a no-op before it changes docs or markers. Active-document cleanup carries the same exact id. OFF and replacement cleanup read their task in the same transaction. Superseded-asset cleanup stays independent because it reference-checks the asset before deleting it.

Each materialization uploads a fresh Yjs snapshot asset and a fresh version asset. This action never overwrites a published R2 object. The final mutation also compares `expectedYjsSnapshotAssetId` with the current snapshot's asset: this rejects a second publication at the same sequence counter. A stale run hands both new assets to the deletion ledger and changes no current content. A successful run patches the existing snapshot doc and publishes both assets in one transaction. It keeps the snapshot doc id, sequence doc id, and lineage generation unchanged.

Materialization starts bounded cleanup of covered update and job docs immediately. It keeps the old Yjs object for 35 minutes for readers that already loaded its header, then checks its references before deleting it. This covers the default runtime's 30-minute action lifetime plus the five-minute upload margin. The separate `putMayArriveUntil` used by OFF, repair, and replacement is a deletion-job settlement deadline: DELETE starts immediately, but a successful early delete keeps the job for another attempt after the deadline. The hourly recovery schedules due jobs. It is not a promise that the first DELETE waits 35 minutes.

## Saved bytes and the editor document

A collaborative file has two truths: the saved bytes (version asset and exact chunks) and the editor document (Yjs). Materialization rebuilds the saved bytes from the document, so it writes them in editor style: the rich editor's Markdown is not byte-stable. That is fine for typing, because the editor is where the text came from. It is wrong for an API write, which promises the caller's exact bytes.

- A public fill (`files/write`, `write-many`, `edit`, `append`) uploads its exact text and its own Yjs snapshot, and passes `yjsSnapshot` to `files_nodes_db_fill_text_node_content`. The fill then installs that snapshot at the filled sequence, like a finished materialization: snapshot doc and asset, update counters 0, the refusal markers cleared, and covered-update cleanup scheduled (delay 0, plus the late-PUT window). It enqueues no materialization, so no background job rewrites the bytes. The snapshot is left out over the 4 MiB state cap; then the old materialization path runs.
- A materialization job whose target the snapshot already covers is stale. `materialize_file_content` (after its header read) and the stale branch of `finalize_file_content_materialization` skip when `snapshot.sequence >= target` and the saved asset has an R2 key. The R2 key condition keeps the job for old data whose saved text has no object yet.
- Covered-update cleanup deletes one update doc per call (`FILE_YJS_COVERED_UPDATE_CLEANUP_BATCH_SIZE`). A fill resets the counters, so the 8 MiB budget no longer bounds covered docs, and 32 docs of 930,000 bytes would pass the 16 MiB read limit.
- Open editors catch up through the live query and snapshot recovery; see "Live updates and recovery" in the `files-editors` skill.

What still reformats (separate task): a person typing in the rich editor saves the whole file in editor style later (the revision changes, so a conditional API caller gets 409 and reads again). Restore, collaboration enable, copy, and Review Save also save editor style today. Agent Bash tools, pending drafts, the Pending tab, and diffs work on editor text, because pending branches are editor documents by design.

Exact text belongs to its source head. Yjs updates belong to the separate log-owner head named by
`yjsContentHeadId`. Exact reads and covered-update cleanup use these separate ranges. Cleanup also
keeps its sequence and lineage checks. A preparing or current head retains both its content asset
and Yjs snapshot asset. Review preserves the editor's public sequence ID; each content head stores
its own counters until cleanup adopts the selected head.
After collaboration turns off, history cleanup also retires its captured log owner. The owner
stays while a current source, index or Review still needs it.

The content write wrapper reuses owner IDs within one mutation, including parallel chunk and
frontmatter writes. Node, Review content, cohort and content-head writes clear these reads before
and after the write. Child mutations do the same. Keep pending flush work when clearing reads,
so a later insert uses the new selected content without losing earlier writes.

The two toggles answer a permission refusal with different words, and that is not an oversight: the mutation asks the permission question itself and bubbles the shared helper's `Permission denied`, while the action only learns that its preflight query said no and answers `Not found` for every reason, exactly like `restore_snapshot_r2`.

Public `files/read` serves the selected saved version asset through byte pages. It does not reconstruct Yjs text or wait for materialization. Recent editor changes may be newer than these bytes. The read header `X-File-Is-Latest: false` reports that gap (`unmaterializedUpdateCount > 0`); see "Revision and freshness" in the [public API spec](../public-api/SKILL.md#revision-and-freshness).

## Where the mode comes from

Creation, Properties, and whole-file replacement choose the mode:

- `POST /api/v1/files/write` and `/write-many` accept an optional `nonCollaborative` boolean in the body. It is read only when the write CREATES the file; a write over a file that already exists keeps the mode that file has. See the `public-api` skill.
- The Collaboration checkbox in the Properties dialog (`packages/app/src/components/files/files-properties-modal.tsx`). Turning it ON has no confirm step. Turning it OFF asks first and names the deleted history and comments. The checkbox text says in plain words what the mode gives: you edit with teammates in real time and see what they edit. It is the same in every state. While the box is disabled, hovering it shows why in a tooltip. A proposal review can stay mounted across the toggle, so it must block old pane writes and reload the prepared branches.
- A sealed service `create-target` request with required `nonCollaborative: true`. The declared
  `contentType` must be an editable text type, or the request is refused. The choice stays on the
  service target while the empty placeholder is a blob, then successful conversion publishes the flag.
- A `nonCollaborative: true` create on the public `/api/v1/files/write` door. It inserts a
  non-collaborative Markdown file with a content/version R2 object (same as other non-collab creates).
  This is how a plugin backend creates its owned files. Agent text creation starts as a private collaborative draft and publishes its stored mode on Save.
- A new copy inherits the source's mode. Copying or restoring text over an existing text file keeps that file's mode. Copying or restoring text over a stored file uses the source's or version's mode.

Member uploads never create a non-collaborative file. A service upload and the public write door's
`nonCollaborative` flag are the narrow exceptions. After
the content type check, UTF-8, NUL, size, document-build, and frontmatter handling succeeds, a service upload publishes chunks,
one content/version snapshot and one file snapshot, with no Yjs asset, snapshot, sequence, or update
docs. A deterministic fallback stays a blob, preserves any service lock provenance, and leaves the
node `textKind` and `collaborationEnabled` null. There is still no lazy Yjs creation: a collaborative file gets its document eagerly.

## Save and background indexing

Save stays in the foreground. The editor shows Saved only after the source bytes, exact text
chunks, version history and receipt are durable. Opening the file or reading its text sees that
source at once. Search, metadata filters, table sort values and suggestions may follow later.
Do not show indexing status, a toast or an Activity. This rule applies to saved text and metadata:
derived search work must not hold up source Save.

For `replace_file_content`, each submitted text has one `requestId`. Retries reuse it. Later typing
gets a new request. The request is bound to the actor, workspace, file and content hash. Its
committed receipt returns the original result without publishing again. Keep this receipt for the
file's lifetime, also after moving to Trash, restore and history cleanup. Last committed Save wins; retrying
an older completed Save does not overwrite it.

A new request with the same text still gets its own history asset, charge, receipt and revision.
At commit, Save can reuse the current exact chunks when the last native Save recorded the same
hash for the selected asset and head. Other content writes clear that hash. Without a match, Save
selects the staged head. The hash check never replaces the permission or Move checks.
An index run already building those same bytes can publish them for both Saves. Move wakes the
cleanup of an unused Save head after it releases the file.

`files_content_saves.ts` stages exact source chunks in separate transactions and selects the ready
head in one final mutation. Save uploads the version and stages its private source pages together.
It waits for both tasks, also on failure, before sealing. A ready receipt must always mean the
upload finished, because a retry can publish it. Permission and write-policy checks run again at publication. Other
members' drafts stay intact. Exact source stays while a live source, index build, published index
or Move needs it. A Yjs log keeps its owner record. Version assets follow normal history retention.
Retirement deletes only unreferenced source chunks and headers in pages.

`files_index.ts` builds one captured version per file. Saves can replace its pending request, but
do not restart its active build. Each step checks its step number and generation. The workspace
publication queue serves ready index, Move and Review work in order. It stays held through staging,
the view switch and cleanup. Source Save does not wait for that queue. Readers use the last complete
index until the next complete one is selected. See [metadata](../file-metadata/SKILL.md).

The queue runs by each ticket's place (`order`, index `by_organization_workspace_order`), then by
creation order. A new ticket takes `Date.now()`, which is close to the start of its transaction,
like `_creationTime`, so different jobs keep first in, first out as before. Every root of one Move
takes the place of the Move's first root (see [files-explorer-tree](../files-explorer-tree/SKILL.md)),
and every unit of one Review the place of its first unit. So index work for files saved during a
long Move or Review waits for the whole job, not only for the part that runs now.

A small file publishes in one step. When its run is first in the queue and the slot is free, one
mutation deletes the old index docs, inserts the new ones, marks them published and gives up the
ticket. It never takes the slot and writes no view marks: readers see the old docs before that
transaction and the new docs after it. A run takes this step only when its whole change fits a
proven bound: all new docs fit one candidate page, and the file has at most 4 old text docs and 4
old metadata docs in the replaced ranges. `publish_at_once` in `files_index.ts` explains why this
stays inside the Convex transaction limits. A first index of a new file has no old docs, so an
import of small files takes this step. A bigger change takes the paged steps (tag, install,
publish, cleanup) unchanged. Both paths check the same run, file and placement first, so a deleted
file or an older run publishes nothing.

`start` prepares a small file itself: at most 76,800 characters of text (64 index chunks of 1,200)
and at most 64 new index docs. It reads the text length from the last saved chunk first, so a
longer file reads and chunks no text in `start`.
So a small run takes its queue ticket inside `start`, and a bigger file prepares in the
`prepare_candidates` action and takes its ticket when that ends. A test that drives a Move,
Transfer or Review by hand first finishes the index runs ahead of it (`test_finish_index_queue`),
because the test harness does not run their next jobs.

A ready run can park early if it finds an older ticket (see below). Otherwise it gets one
`advance` step. That step parks the run if it is not first or the slot is busy. A parked run has
no scheduled step and recovery skips it. The job at the front gives the queue
to the next job when it ends, in the same transaction that gives up its ticket. If the next ticket
is a parked index run, or a ready run whose job failed, it schedules that run's next step. A ready
run whose job is still pending or running moves the queue itself. If the next ticket is a Move or a
Review, or a stale ticket, it schedules a `wake`. A ticket given up while another job holds the slot hands off nothing:
that job hands off when it frees the slot. Every normal path that ends or gives back the first
ticket hands the queue on this way: an index run's end, a Move or Review group's end, Stop, timeout,
failure, Skip, a pause for a choice, and a wait for a Rename, Copy or folder repair. Most of them
have a test that runs only that one step and checks the next file's job; failure, lost access and
the Copy wait share their code with a tested path. So a parked index run never wakes the queue, and a
burst of small files schedules no `wake` at all, also behind a first Move. Besides the release (and
`wake` itself when it deletes a stale first ticket), only a waiting Move or Review that looks at the queue
wakes it (`files_index_db_wake_behind`), when the slot is free and the ticket just before its own is a Move
or Review, because that ticket may be stale. A wake does not schedule an index run again while its step
is still pending or running, and it does not start a second poll for a Move that already polls. The
`files_index.recover` cron retries failed steps, a lost hand-off step too, and wakes each workspace
that has a ticket. It skips from one workspace to the next in the ticket index, so idle workspaces
cost nothing. So if a hand-off or a wake job fails, the next cron run repairs the queue. When that
runs depends on the scheduler. This keeps queue work per step about constant, also when thousands
of files wait after a large import.

Known limit: index queue speed (accepted 2026-12-14, review before any big-import feature).
Each workspace has one publisher. A small file now takes one publish step at its turn; a bigger
change holds the publication slot for about 8 small serial steps. Before the one-step publish, one
workspace indexed about 45-75 files per minute (measured on the local backend with 4 CPUs; it was
5-10 before the parked queue), so a 10,000-file import was fully searchable after about 3.7 hours,
and 500,000 files after about 7.7 days. With the one-step publish the same workspace indexed
105-127 files per minute for a burst of 2,000 small files, and 300-390 per minute after the writes
ended (local backend, 2026-12-16). Until a file is
indexed, search, custom-field sort and filter, and suggestions miss or show old values for the
newest files. Opening and reading files is not affected. A Move or Review keeps waiting while the
queue ahead of it changes or the job at the front does work. It can time out if that job stops making
progress (see "waiting_for_index" in the activities skill).

Known limit: a write burst still delays other background work a little (U2). Since small files are
prepared inside `start`, due jobs run a few seconds late during a burst instead of up to a minute.
All index jobs run in the deployment's one scheduler, which runs due jobs in time order. The local
backend runs at most 8 of them at a time, and an action keeps its place while it waits for its own
queries and mutations. So every job a write schedules can make other jobs late, in every workspace.
A small file needs a `start`, which also prepares it, and an `advance` for its one-step publish.
A run that parks during admission spends one extra `advance`. A bigger file also schedules a
`prepare_candidates` action, and a bigger change about 9 `advance` steps.

Measured on the local backend with 2,000 small files written by 6 writers in about 4.5 minutes:
- Before the one-step publish (12 index jobs per file): up to 420-586 jobs waited. Due jobs ran
  23-36 seconds late (95%), at most 47-55 seconds, and the workspace indexed about 70 files per
  minute.
- With the one-step publish, before the queue hand-off (2026-12-16): about 5 index jobs per file
  (`start`, `prepare_candidates`, a `wake` when the file parked, `advance`, a `wake` when it gave
  up its ticket). Up to 1,050-1,231 jobs waited. Due jobs ran 95-106 seconds late (95%), at most
  105-280 seconds. While the writes ran, the scheduler ran almost only `start`,
  `prepare_candidates` and `wake`.
- With the queue hand-off (2026-12-17): 3 index jobs per file, no `wake`. Up to 497-633 jobs
  waited. Due jobs ran 44-55 seconds late (95%), at most 54-64 seconds, and the workspace indexed
  130-147 files per minute. Almost all waiting jobs were `start` and `prepare_candidates`: one
  `prepare_candidates` action held a scheduler place for about 1.2 seconds, so the scheduler ran
  fewer files per minute than the writers added.
- Preparing small files inside `start` (2026-12-17): 2 index jobs per file. Up to 27-33 jobs
  waited. Due jobs ran 1.5-2.4 seconds late (95%), at most 4.9-6.7 seconds, and the workspace
  indexed 157-173 files per minute. A Move started during the burst waited about 180 seconds for
  its turn in the queue (first in, first out).

Accepted costs of this design:
- At the end of preparation, look up the newest ticket with an order more than 2 seconds below
  the new ticket's order. This trial gap only saves an extra step when a file can park early.
  It never delays a job or decides whose turn it is. The only older ticket can be first. A long
  transaction can also commit a ticket with an earlier order. Either can still cause a retry.
  Reading the first ticket on every start conflicted with each publish that deleted it. In a
  2,000-file burst a few starts took 53-146 seconds. Reading the ticket just before the new one
  conflicted with other starts. In O9 that raised peak pending jobs from 42 to 1,262 and start
  delay at the 95th percentile from 5.9 to 262 seconds. Moves and Reviews still read the ticket
  just before their own in a later step.
- For the first 800-1,000 files of a burst each queue step took about 0.5 seconds, then about 0.1
  seconds. The tiny `retire` jobs waited the same 0.5 seconds while the scheduler was mostly idle,
  so the delay is likely the local backend's scheduler starting "run now" jobs, not our code. Only
  fewer jobs in a row would cut it.

Next step:
- q4: change the reader design (partitioned search ranges with their own versions, or a search
  engine with atomic publish). Weeks. It is the only option that removes the one-publisher limit.

Exact saved text and the live Yjs log have separate owners. Materializing new exact text keeps the
same Yjs log owner, so edits arriving during materialization remain visible. Indexing must never
rewrite Yjs snapshots, counters or update tails. A Review replacement can select its own prepared
Yjs log. The temporary owner-field migration preserves each existing head's own log.

Database page sizes are work units, not file-size limits. The existing whole-text editor and
request limits still apply; this change does not remove browser, parser or transport limits.

## What the editors do

`files_resolve_effective_editor_view` (`packages/app/src/lib/files.ts`) clamps on the document shape only: a `plain_text` document has no rich view, and that is the whole rule. A non-collaborative file supports every view its shape supports. A non-collaborative `rich_text` file opens in the rich editor by default (`FileEditorRichTextNonCollab` in `file-editor-rich-text.tsx`), and its diff view compares the committed text against the member's local edits (`FileEditorDiffNonCollab` in `file-editor-diff/file-editor-diff.tsx`) when the member has no proposal on the file. When the agent left a proposal, the diff view reviews that proposal instead (`FileEditorDiff` with `nonCollaborative`; see `../files-agent-pending-updates/SKILL.md`).

The proposal review (`FileEditorDiff`) is the exception: it loads the proposal's branches and saves through `save_file_pending_update` (see the `files-agent-pending-updates` skill). Every other editor here loads its text with `get_non_collaborative_file_content`, which returns the committed text and its `textKind`. Save is explicit and calls `replace_file_content` with the whole local text. Last write wins; editors keep no base-asset token. There is no Sync button, because there is no shared document to merge. Restoring an old version uses `restore_snapshot_r2`. If the file had collaboration off when restore started and still does when it commits, the restore wins over intervening saves and keeps the replaced text in history. Stored and collaborative source files retain their restore checks. Switching views loses unsaved edits on purpose: each view edits its own copy of the stored string. The same is true when the file is closed, or when another member turns collaboration on while the editor is open. None of those are silent: every non-collaborative editor compares its live text against the last saved text in its unmount cleanup, and warns through `file_editor_warn_unsaved_text_dropped` (`packages/app/src/lib/file-editor.ts`) with a "Copy text" action that puts the dropped text on the clipboard.

The rich editor serializes the whole document back to Markdown on save, so the first save may reformat the file (the toolbar shows a hint while that is true). Every later save of the same content is byte-identical: an idempotence test suite over `nonCollaborativeExtensions` (`extensions.test.ts`, mirrored in `shared/files.test.ts`) protects that. One special case: a table cell holding a code span with a backslash serializes through an HTML `<code>` tag with HTML number codes for the pipe and backslash, because plain Markdown cannot spell that content inside a table row.

Adding a comment in the rich editor saves the file at once — the thread anchor must live in a committed version, or resolving from the sidebar would target text nobody saved. The Comment button is disabled while unsaved edits exist; the member saves first, then comments. A comment added from a tab with older text saves that older text plus the mark. It does not re-read or merge another tab's changes. The other text stays in the File Snapshots dialog.

# Read-only Check

Read-only is checked after ACL and before both content-write doors. `yjs_push_update`, snapshot
restore, and operator Yjs repair check the file's own flag in their final mutation before writes.
A refusal returns `read_only`. Clearing it before the final mutation allows an otherwise valid
write. A parent flag does not block a child's content. See `../files-read-only/SKILL.md`.

When the editor loses write access, capture unsaved text before dropping queued updates or reloading
the saved document. Files' Unsaved text entry keeps that capture in the current tab for Copy,
Download, or Discard. Materialization still processes Yjs updates committed before the refusal.
This work finishes already saved content; it does not accept a new user edit.

# Limits

Constants in `packages/app/shared/files.ts`:

| Constant                                        | Value         | What it bounds                                                    |
| ----------------------------------------------- | ------------- | ----------------------------------------------------------------- |
| `files_MAX_TEXT_CONTENT_BYTES`                  | 900,000 B     | Visible text read from or written into a Yjs document              |
| `files_MAX_YJS_WIRE_BYTES`                      | 930,000 B     | One transported Yjs value: one update doc, one pending-state page |
| `files_MAX_YJS_RECONSTRUCTED_STATE_BYTES`       | 4 MiB         | A whole reconstructed Yjs state, and a sealed pending full state  |
| `files_MAX_YJS_REPAIR_RECONSTRUCTED_STATE_BYTES`| 16 MiB        | Operator repair reads only; normal reads and writes never use it  |
| `files_MAX_UNMATERIALIZED_YJS_UPDATE_BYTES`     | 8 MiB         | Total bytes of not-yet-materialized update docs per file          |
| `files_MAX_UNMATERIALIZED_YJS_UPDATE_COUNT`     | 256           | Count of not-yet-materialized update docs per file                |

The unmaterialized budgets are counters on `files_yjs_docs_last_sequences`, maintained by the update writers and recomputed exactly at each successful materialization. A push that would cross a budget triggers an immediate materialization and asks the caller to retry.

# The Two Materialization Refusal Fields

Fields on `files_nodes` (`packages/app/convex/schema.ts`; read the docblocks there for lifecycle detail):

- `contentShapeMismatchAt`: set when materialization finds the reconstructed document's shape does not match the node's `textKind`. Readers report a shape mismatch instead of content; the Yjs writers refuse more updates.
- `contentYjsStateTooLargeByteSize`: set when the reconstructed state passes the 4 MiB cap. Materialization does not advance, readers report the failure, and the Yjs writers refuse more updates.

While `contentShapeMismatchAt` or `contentYjsStateTooLargeByteSize` is set, door 1 refuses every update with the repair message — accepting more would only grow the broken log. The pre-existing `contentTooLargeByteSize` (visible text over 900,000 bytes) is a settle marker, not one of the two: content freezes at the last fitting sequence, but writes continue. When an unmaterialized budget trips on a settle-marked file, the reserve gate returns the repair message instead of a false "retry in a moment", because a settled materialization never shrinks the counters.

Operator repair (`repair_file_yjs_state_from_visible_text` plus `finalize_file_yjs_repair` in `packages/app/convex/files_nodes_content.ts`) is the ONLY recovery for `contentShapeMismatchAt` and `contentYjsStateTooLargeByteSize`. Repair prepares exact source in pages, then selects the source and a fresh compact Yjs document together. It clears the markers, resets counters, rotates `yjsLastSequenceId`, and increments `lineageGeneration` and `pendingContentVersion`. Indexes follow in the background. The new identity stops old live writers and workers. Existing proposals and saved-sequence markers become stale without changing their stored docs. The old content asset stays under normal snapshot retention. Run repair through the `convex-admin-ops` skill.

# Text Normalization Policy

- BOM: drop exactly one leading U+FEFF at every string→document producer, through `files_normalize_text_document_input` (`packages/app/shared/files.ts`), BEFORE any byte count. Stored text never begins with a BOM, so Monaco's silent BOM strip cannot make a file dirty on open. The same call normalizes CRLF and lone CR to LF.
- Trailing newline: preserve exactly. The plain-text getter and setter are byte-transparent; they neither append nor trim a final newline. The Markdown getter's forced trailing newline is rich-text-only behavior.
- The producers own normalization; the Yjs bridge below them stays byte-transparent. Normalizing only inside the setter would give one file different truths in the document, the R2 snapshot, the chunks, and the stored size.

# Search Chunks

The Markdown chunker (vendored `@mastra/rag`) cuts a long word by code points, never inside a surrogate pair: Convex refuses to store half of an emoji. Saved and draft workspace Markdown search joins adjacent fragments when their raw text fits in 1,200 JavaScript characters. It keeps the original offsets and line numbers and computes code and table flags from the joined range. Mounted files use the plain-text splitter. Search returns `hasChunkAbove` from the chunk number. Exact text pages have their own boundaries.

`files_chunk_plain_text` (`packages/app/server/files-plain-text-chunking.ts`) tiles raw text into contiguous, zero-overlap chunks with the same 1,200-unit cap and doc shape as the Markdown chunker. For plain text, `textChunk` and `plainTextChunk` contain the same raw substring, so search and reads see byte-identical content. A single line longer than the cap is split MID-LINE into cap-sized surrogate-safe pieces; each piece reports that one line's number, and concatenating chunks in order reconstructs the input exactly. One accepted regression: a search token that straddles a cut inside a split line is findable in neither chunk.

# How Plain-Text Files Are Created

These doors create a `plain_text` node:

- Upload conversion: `finalize_uploaded_text_file` (`packages/app/convex/r2.ts`) reads the node's stored content type and converts every editable text upload (Markdown to rich text, every other editable text type to `Y.Text`). Deterministic failures (a type that is not editable text, over-cap, invalid UTF-8, NUL bytes, refused document build) fall back to a stored blob through `settle_upload_conversion_fallback`, which dispatches the upload plugin event — only a successful conversion suppresses it. Service uploads (`/api/v1/files/service-uploads/*`) feed the same conversion: their create-target leaves `processingWorkId` unset for editable text types, but their fallback blob dispatches no plugin upload event (see the `public-api` skill). Over-cap FRONTMATTER is not a fallback: the markdown itself is valid, so the upload still converts. Like Save, the finalize mutation stores only the exact text chunks and stats, then requests a background index run. The paged index worker builds the search chunks and indexes all of the frontmatter, so nothing over a cap can throw inside the infinite-retry conversion workpool. The request also covers an index run that the upload's metadata started before the text existed: that run cannot drop the text, because the worker indexes the file again after it.
- Agent write: `create_private_node_by_path` chooses the editable type and text shape from the name, with plain text as the fallback (`files_default_text_shape_for_name`). It creates an owner-only draft with `base.kind: "new"`. The staged text must be sealed before reads, moves, copies, or Save. Save publishes the node, text, assets, history, and receipt in one transaction. A rename keeps the draft's stored type and shape.
- Producer byte output: `files_ingestion` passes a validated MIME and text shape into the private creator. It does not derive the shape again from the name. `server/files-upload-content.ts` shares upload conversion's UTF-8, NUL, normalization, text-size, document-build, and 4 MiB Yjs-state checks. The initial private batch keeps content Preparing until one mutation commits the sealed family and its ingestion receipt. Generated Markdown with over-cap frontmatter stays as exact stored bytes. This differs from normal upload conversion, which converts it and indexes all of its frontmatter in the background.
- Public write routes: `/files/write`, `/files/write-many`, and `/files/touch` take the caller's `contentType`, else the name's hint, else plain text (`files_default_text_shape_for_name` in `public_api.ts`).

A committed collaborative service upload is a normal editable file after conversion. A committed
non-collaborative service upload has the same chunks and version history but no Yjs docs. The service
`delete` route moves either form to Trash and keeps its content, snapshots, metadata, and R2 asset. Only an
unfinished service placeholder may use `files_nodes_db_hard_delete_node`.

The sidebar New-file flow creates a Markdown file with a default name, and a rename (`rename_node`, the pending-move proposal, and accept) keeps the stored content type, so no name can move a file to another type. Files of other types enter the workspace through uploads, the agent's write doors, and the public write routes. An extensionless destination is a valid rename target, which keeps mixed file/folder swap cycles working.

`data_import.create_upload_targets` (`packages/app/convex/data_import.ts`) is not a third path, by decision: it mints its assets with `processingWorkId: null`, so the R2 event finalizer records the object and never starts the editable-text conversion. An operator import stays a stored blob whatever its name.

Upload conversion keeps the original upload asset id until its final mutation. That mutation first
accepts an exact repeated publish, then checks that the node still uses the original upload. If the
node was deleted or replaced while R2 writes ran, it removes only that action's unpublished output.
It leaves saved snapshots alone. A later write policy still allows the accepted upload to finish.

# Generic Text Function Names

Editable create publishes the node, Yjs pointers, both live asset references, and the first version snapshot in one `create_file_node` mutation. The action waits for both initial R2 PUTs before failure cleanup, then hands every possibly written exact key to the durable deletion ledger. There is no second creation-finalizer mutation and no committed half-published editable file.

These six Convex functions serve both rich Markdown and plain-text files. Their generic names match that shared role:

- `create_text_node` (`files_nodes_content.ts`, the only public one)
- `get_file_text_content_db_state_by_path` (`files_nodes_content.ts`)
- `get_file_last_available_text_content_by_path` (`files_nodes_content.ts`)
- `finalize_text_file_node_from_r2_assets` (`r2.ts`)
- `finalize_uploaded_text_file` (`r2.ts`)
- `match_text_file_lines` (`files_nodes.ts`)

The sidebar `create_text_node` and mount/import creation end in `files_nodes_create.create_file_node`.
The separate `files_nodes_create_preflight` query checks the path before uploads. The final mutation
repeats access and policy checks, chunks content, and publishes all file docs in one transaction.
It shares the database helpers in `files_nodes_create_db` with folder creation and the public API.
Keep membership and write-access queries separate so their cached results remain reusable.

Both text shapes keep their exact source in pages of up to 16,000 UTF-16 code units. A `files_text_chunks` header holds line bounds, character offsets and an ID for its own `files_text_bodies` row. Reading those bodies in order preserves the original text, including CRLF. Deleting the header deletes its body in the same mutation.

Move and index cleanup find tagged rows in `files_view_marks`. Each tagged exact page, saved search row and saved metadata row has one mark. Tagged rows in the two draft index tables have no mark: cleanup finds them through their own `by_move_view` index. Its source keeps `moveView` for visible reads. The mutation wrapper updates the mark when the tag changes and removes it when the source is deleted. Cleanup reads only its own cohort, source table and selected view. It limits the bytes of the source rows as it reads them.

Search rows store plain text and the original character range. After the path and access checks, search reads that range from the hit's saved content head or the draft's current indexed revision and Move view. A hit can span two pages. The index can still serve a previous saved head while the next Save is indexing.

# Public Link Reader

"Anyone with the link can view" shows one file to visitors who have no account
(`packages/app/convex/files_share_links.ts`, `get_share_link_view`). For editable text it follows
these rules.

- It reads only committed text. `files_saved_content_db_text_headers` selects the file's saved
  content head through `by_contentHead_yjsSeq_chunk`. The public reader counts each header and body read. It joins
  them with `files_merge_contiguous_chunks`. It never reads pending chunks, proposal branches,
  unsaved editor text, or the live Yjs head, and it never asks for materialization. So a
  collaborative file shows its last materialized text, usually a few seconds behind live typing. A
  file with collaboration off shows its last save. A chunk without `yjsSequence` is valid.
- A file with no chunks and an asset size of 0 is empty text. A non-empty file with no chunks, or
  with a gap between chunks, shows the generic unavailable page.
- Supported shapes (`has_shareable_text_shape`): a file whose `textKind` equals the shape of its
  content type (`files_editable_text_shape_of`), or a file with null `textKind` whose content type is
  not editable text. A stored blob with an editable text content type and null `textKind` has no
  committed text to read, so it cannot get a link. If a later replacement produces that state, the
  existing link shows the unavailable page.
- `rich_text` goes through `files_share_rich_text_prepare` in
  `packages/app/shared/files-share-rich-text.ts`. It turns Markdown into HTML with
  `{ cache: false, workLimit, hiddenLinkText }`, checks that HTML with a callback-only `htmlparser2`
  pass, then builds a data-only `linkedom` DOM and reduces it to a small public ProseMirror schema. The
  browser gets that schema's JSON, never HTML or Markdown. `plain_text` files, HTML files included, are
  only redacted and shown as plain text. HTML is never rendered.
- The page shows the same blocks as the editor. Comments and unknown tags show nothing. `sub`, `sup`
  and `kbd` are marks. A `<details>` block is a native disclosure that starts closed and opens with no
  script: `sanitize_dom` gives it the first summary (an empty one when there is none) and one body box.
  Table cells hold any blocks, so a list stays in its cell. A table's `<caption>` and `<colgroup>` are
  not shown, like in the editor. `align` on a paragraph or heading, `<div align>` and `<center>` align
  the text, and blocks inside an aligned `div` inherit it, like in CSS. A style alignment wins over
  `align`. On this page `<div align="center">` around Markdown (a blank line inside) also centers the
  Markdown, like GitHub. The editor does not yet.
- Both paths replace visible `bonobo-file://` references with `[file reference]` and literal
  `data-lb-thread-id` assignments with `[comment reference]`. When in doubt, more text is hidden.
  Comment marks never reach the page. Frontmatter is part of the file and is shown.
  - A link to a `bonobo-file://` address, even with leading spaces, becomes `[file reference]` in the
    rich view and in the plain-text fallback.
  - A link that holds a reference or `!%5B` later in its address comes from a second save that merged
    a file link or image into a typed URL. The name can start in an earlier link's label or go on
    after it. So the link becomes an open file address, and its whole line is hidden.
  - Link or image syntax that stayed text, like `![name](bonobo-file://x)` or
    `<img src="bonobo-file://x" alt="name">` in code or after a typed URL, is replaced whole with
    `[file reference]`, `[image]`, or `[video]`. Its label, `alt`, or title is often the file name.
  - Any `(` right before the address counts as Markdown, because saving the text again can turn `](`
    into `)(` or `%5D(`. A Markdown one hides from the line start, or from the end of an earlier file
    reference on the line. The label is not searched for: it can hold `[`, `]`, or `)`, Marked may have
    removed its escapes, and a merged copy can put a typed `[` after the name. So text before the
    syntax on the same line is hidden too.
  - A Markdown one ends at the address only when `)` or `>)` follows right away, which is what the
    editor writes. A title or broken syntax hides the rest of the line. An HTML one always hides the
    rest of the line, because Marked may have decoded a `&gt;` in its `alt` to `>`.
  - The rich view and the plain-text fallback both remove `<script>`, `<style>`, `<title>`,
    `<textarea>`, and `<xmp>` with everything in them. `htmlparser2` reads the text after an unclosed
    one as raw text. That text is the page's HTML source, and the text rules above cannot hide names in
    it. So a typed `<xmp>` removes the rest of the page.
  - Typed HTML with an open quote can make an image or video tag take in the next tag. Then the tag
    can get the other image's `alt`, often a private file name. So an image or video with a `<` in any
    attribute name or value shows no `alt`. The preflight checks every raw attribute before repeated
    ones are dropped, and matches the media by its tag and first decoded source. Other copies with
    that same tag and source lose their `alt` too. A real `alt` with a `<` in it is hidden too.
  - A name has no length limit, so there is no fixed window. The look-back is linear in the text
    length. An image in the line counts as `[image]` text in both paths, so the look-back goes past
    it. A hard break or a video ends the line.
  - A comment attribute value stops before `bonobo-file:`, so it cannot hide a file reference from
    these rules.
  - A visible `!%5B` hides the rest of its line as `[image]`, and a link or external media URL that
    holds it is dropped. A second save can pull the image into the URL before it, with the start of
    the name and without the file address.
  - A link whose text a replaced range touches loses its address, because a typed URL can run into
    the name. Its text stays. An image that a range touches becomes text too.
- A public link or external media URL must be absolute HTTP(S) with no user name or password, at most
  8 KiB long, with a host part of at most 255 characters, and with no reference text in it. Any other
  link is dropped and its label stays as text. The page does not parse the server's link again. It
  checks only its shape: printable ASCII, HTTP(S), and no `@` before the path. A browser's URL parser
  can refuse a host that Node accepted, and that would otherwise break the whole page.
- Limits.
  - These refuse the text: Markdown parse work above 40,000,000 units (`MAX_MARKDOWN_WORK`), HTML
    above 8 MiB, parser nesting above 256, more than 128 attributes on one tag, or more than 256
    open SVG/MathML contexts.
  - Nested ordered and task lists that make Tiptap copy more than 2,000,000 characters of lower
    items (`MARKDOWN_MAX_LIST_COPIED_CHARS`) also refuse it. Those copies cost memory, not time.
  - These fall back to plain text: a rich document above 2,000 nodes or 32 levels, above 900,000
    characters of text and attribute strings, or with JSON above 900,000 bytes. A link's URL
    counts once per text node it covers. HTML that the DOM parser cannot read falls back too.
  - The fallback shows the full visible text as plain text, with `formattingFallback: true` and the
    note "Shown as plain text because this file has a lot of formatting." It shows no media.
  - Plain text above 900,000 bytes after redaction is refused. The whole view must fit in
    1,000,000 bytes (`getConvexSize`).
  - A refusal shows the generic unavailable page. The reader never returns partly processed or cut
    text.
- `revision` is an opaque SHA-256 hex digest. It covers a format version, the link doc, the file's
  asset id, key, and size, its name, content type, `textKind`, `collaborationEnabled`, the ids,
  indexes, and sequences of its committed chunks, and every media entry with its availability. A
  saved edit, a replacement, a mode toggle, or a media change gives a new revision. The live Yjs head
  is never part of it. `create_share_link_download_urls` answers `stale` for an old revision.
- There are no public text downloads. The page has no Download button for text, and
  `create_share_link_download_urls` refuses the `file` target when `textKind` is not null. It never
  signs the text object or a version snapshot. Other files download their original bytes as
  attachments through `files_get_signed_download_serving`. Only inline-safe images and videos show
  in a viewer.

A content save in place keeps the link, because it is the same file with new text: Yjs pushes,
`replace_file_content`, both collaboration toggles, version restore, pending Save, a pending copy
accepted onto a saved file, and in-place API or plugin fills. A replacement that moves the file to Trash
and creates a new node ends the old link. The new node has no link. The full lifecycle is in
`../access-control/SKILL.md`.

# Related Skills

- `../files-agent-pending-updates/SKILL.md` — the paged pending-state pipeline that door 2 protects.
- `../convex-admin-ops/SKILL.md` — the operator runbook for the markers and the repair action.
- `../ai-chat-agent/SKILL.md` — the agent tools that read and write both shapes.
- `../file-metadata/SKILL.md` — the flat key-value map stored next to a file. It is not part of the document, so neither write door sees it, but it shares the write policies and the `content.write` permission.
- `../public-api/SKILL.md` — the public routes; `/files/write` accepts every editable text type.

# Form

Objective HTML and template rules for `summarize-pr`. Do not deviate from them. The rules marked ✓ are checked by `scripts/check.mjs` or `scripts/render-charts.mjs`.

## Page

- ✓ The page is a copy of `template.html`. Fill only the `{{…}}` slots and the content between them. Do not change the `<style>` block or the module script. Freeform blocks (see [Freeform blocks](#freeform-blocks)) are the only HTML that the template does not have.
- ✓ No `{{…}}` slot is left in the page.
- The page is one standalone HTML page (published as a private Claude Artifact or written to a caller's path). `<title>` and `<h1>` are the PR title, exactly as on GitHub.
- The template keeps the reader's position when the page reloads after a new publish. It saves the block at the top of the window (a heading, a note or a diff, found again by its text or its file) and the distance into it, and scrolls back to it while the diffs and charts load. A link to a part of the page (`#…`) wins over the saved position. So publish each update to the same URL, and do not rename sections or diffs without a reason.
- ✓ `<main>` has `data-repo-url` (`https://github.com/<owner>/<repo>`), `data-pr` (the number) and `data-head-sha` (the full SHA of the head commit). The template makes all GitHub links from these values.

## Header

- ✓ No eyebrows (small labels above headings) anywhere on the page.
- No "Pull request" label, branch name, file count, budget meter or budget text.
- ✓ `.stats` has `data-pr-additions` and `data-pr-deletions` from `pr.json`. The template shows `+shown (PR additions, faint) −shown (PR deletions, faint)`, and test names count as shown additions (removed tests as shown deletions).
- The template puts a link to the PR (`<repo>#<number> ↗`, outlined in the accent color) at the top right of the header, with the `<h1>` flowing around it. In a narrow header, the link goes below the `<h1>`. Do not add another PR link.
- One `.chip` for each experiment or flag that gates the change: `experiment: <name>`.
- Author text:
  - tl;dr: `<div class="story">` with `<p class="lede">` lines. Start them with `<b>Before</b>` / `<b>Now</b>` when it is a before/after.
  - Prose: `<p class="note">`.
  - `[!NOTE]` → `<aside class="callout"><div class="callout-label">Note</div>…</aside>`.
- A discarded idea, in the header or in a section: `<aside class="discarded"><div class="discarded-label">Discarded idea</div><p>…</p></aside>`. The template shows it muted, with a dashed line on its left.
- A decision, in the header or in a section (see [Decisions](#decisions)).
- Convert the Markdown to HTML: `<code>`, `<em>`, and links with `target="_blank" rel="noopener"`. A `#123` reference becomes a link to that PR or issue.
- ✓ A GitHub link text leaves out the owner when it is the owner of the PR's repo: `api#502`, not `acme/api#502`. Keep the owner for a repo of another owner. Use typographic quotes and apostrophes (’ “ ”) and `→` for `->`.

## Decisions

- ✓ Each decision is a collapsible, closed by default (no `open`):
  ```html
  <details class="decision">
  	<summary>
  		<span class="decision-label">Decision</span>
  		<span class="decision-head">
  			<span class="decision-title">…</span>
  			<span class="decision-origin" title="Made while implementing, without being discussed.">Implicit</span>
  			<a class="decision-slack" href="…" target="_blank" rel="noopener" title="Slack discussion" aria-label="Slack discussion"><svg …>…</svg></a>
  		</span>
  	</summary>
  	<div class="decision-body">
  		<p class="decision-why">…</p>
  		<p class="decision-cost"><span class="decision-label">Trade-off</span><span>…</span></p>
  	</div>
  </details>
  ```
- ✓ The summary starts with the "Decision" label and has the title. ✓ Only an implicit decision has the `.decision-origin` label, with the text "Implicit". Leave it out for an explicit decision.
- ✓ A decision links Slack only with one `.decision-slack` icon, last in `.decision-head`. ✓ Its `href` is the URL of a Slack message. Copy the full `<a>` with its `<svg>` from `template.html`. Leave it out when no Slack discussion exists.
- ✓ The body has the reason (`.decision-why`) and then the trade-off (`.decision-cost`, with the "Trade-off" label).
- A discarded idea of the decision goes in `.decision-body`, after the trade-off.
- An assumption: `<div class="assumption"><div class="decision-label">Assumption</div><p>…</p></div>`, with one `<p>` for each assumption.
- The template shows a decision as a card, with an arrow at the end of the title row that points down when the decision is open. It shows the Slack icon in gray before the arrow, and in the accent color on hover. The Implicit label, the Slack icon and the arrow are centered on the first line of the title. It shows the reason in gray, and the "Trade-off" label in the accent color, above the trade-off. It shows an assumption with a dashed border.

## Terms

- Each term is `<dfn class="term" data-tip="<explanation>">term</dfn>`, at its first use in the page text (lede, notes, callouts or tables), as the reader sees it in the sentence: `<dfn class="term" data-tip="A write to the new table next to the write to the old table, while the data moves.">shadow write</dfn>`.
- ✓ Each `<dfn>` has `class="term"` and a `data-tip`. ✓ Each term has only one `<dfn>`: write the other uses as plain text. The template finds each other use in the page text (also the plural, in any case) and gives it the same dotted underline and tooltip.
- Write the term in the `<dfn>` in its singular form. When the first use is a plural, put the `s` after the `<dfn>`: `<dfn class="term" data-tip="…">shadow write</dfn>s`.
- `data-tip` is plain text, except inline code: put a code name between backticks, as in Markdown (`` data-tip="The image resize Lambda (`image-resize`)." ``). The template shows it as inline code. ✓ No HTML, and ✓ each backtick has its pair. Use no other Markdown. Use typographic quotes (’ “ ”), never a straight `"`.
- The template does not mark terms in headings, links, inline code, diffs, charts and test names. When a term is first used there, put its `<dfn>` at its first use in the page text.
- The template shows the explanation in a tooltip on hover, on keyboard focus and on tap, with the term name as a small label. Only the `<dfn>` is in the Tab order. Do not explain the term in the sentence too.

## Sidebar

- ✓ The sidebar index has one link per `<section id>`, in page order.
- ✓ When `preview-url.txt` has a URL, put it in the `.preview-link` slot (write `&` as `&amp;`). When it is empty, remove the `.preview-link` element. Link only the production preview, never the development preview or the commit preview.
- The template gives the rest: a sticky 12px index on the left with the current section marked, the Split/Unified diff layout control below it, and the preview link below that. Split is the default, and the page keeps each viewer's choice. Below 860px (for example on a phone), the index is a row above the content, the diffs are unified, and the layout control is hidden.

## Sizes

- All text is 16px. Only the sidebar index and the small labels (Note, Discarded idea, Decision, Implicit, Trade-off, Assumption, table headers, the layout control, the ↗ link, the preview link, the comment author, the term name in a tooltip) are 12px. h1 is 28–40px and h2 is 22px. Do not add other sizes.
- Inline `<code>` has a gray background. Test names are muted until hovered. The template does both.
- The text (lede, notes, callouts, discarded ideas and test names) ends where the first `<h1>` line ends, so it leaves the same space for the PR link. Charts and diffs use the wider column. In a narrow header, the link goes below the `<h1>` and the text uses the full width. The template does this.

## Budget

- ✓ The shown lines are at most **20%** of the PR's additions + deletions. The shown lines are the added and removed rows of each shown diff (a line diff of the shown old and new code), plus the test names. Unchanged rows, blank lines and the thread text do not count, so the budget uses the same counts as the page header. Unchanged rows are still not free: show only the context that the reader needs to place the change (for example the enclosing structure), shortened as the [Code](content.md#code) rules say. A hidden block counts as one unchanged row, and its lines do not count. `check.mjs` reports them as "hidden lines".

## Diffs

- Each diff is `<figure class="diff" data-path="<repo path>" data-line="<n>" data-lang="<language>">` with `<script type="text/plain" class="old">` and `<script type="text/plain" class="new">`. A new file has only `new`, and a deleted file has only `old`. A diff can show only a part of a file, and one file can have more than one diff. Add `data-name` only to show a shorter name than the path, or to show a move: for a move, `data-path` is the new path and `data-name` is `<old path> → <new path>`.
- ✓ `data-line` is the line of the first changed line of the shown code: in the head commit, or at the merge base for a diff with only old code. Pick a line that the PR adds or changes, because the “Files changed” tab has an anchor only for a line in its diff. The header link then opens the shown code, not the top of the file.
- The template renders each diff with @pierre/diffs@1.5.2: split by default (unified below 860px), wrapped lines, no line numbers (the code is shortened), simple hunk separators, and no collapsed lines except hidden blocks. Before the library loads, it shows a plain unified diff.
- The diff viewer, the plain diff and the budget ignore leading and trailing whitespace, as GitHub’s “Hide whitespace” does. A line that only changes its indentation (for example, code that the PR wraps in a `try` or moves into a new function) is an unchanged row, and each side keeps its own indentation. Thus show such code with its real indentation on each side, and do not shorten it only because the PR re-indents it.
- If a diff still shows the same line as removed and as added (code that the PR moves to another place in the shown code) and the reader cannot easily follow it, split the diff into smaller diffs, so that each one shows one change.
- The diff header shows the path and only `↗`, which opens the PR's "Files changed" tab at the `data-line` of the diff.
- ✓ Each code line is at most 100 columns, with a tab as 2 columns. Break long lines as the repo formatter would.
- When possible and reasonable, wrap each comment in the shown code (code comments and page comments, on both sides) at 80 columns, with a tab as 2 columns, so that it fits one side of the split view. Break at a phrase boundary, so that a short last line (for example `// first.`) does not stay alone.
- Keep the repo's indentation (tabs or spaces, matching the file).
- Make each diff easy to read, also when the PR code is not. Put blank lines in the shown code as [space-around.md](../space-around.md) says, on both sides of the diff. A `// ...` counts as the code that it leaves out: put a blank line after it when that code ends a step (for example a guard). Blank lines do not count toward the budget.
- Do not let the indentation jump: when the shown code is inside a block that you leave out (for example a `try`), show the block's opening and closing lines, shortened.
- <a id="hidden-blocks"></a>A hidden block is unchanged code between a line `//{` and a line `//}`, at the indentation of the code. Write it on both sides, with the same lines (only the indentation can differ). For example:
  ```ts
  function requireEditableNode(tree: WorkerTree, nodeId: string): WorkerNodeAccessor {
  	//{
  	const accessor = tree.hierarchy.has(nodeId) ? tree.getAccessor(nodeId) : undefined
  	assertAbTestAttributesAreMutable(tree, accessor)
  	//}
  	assertCustomCodeIsMutable(accessor)
  ```
  - ✓ The two markers are on their own lines, and blocks do not nest. ✓ Each side has the same number of blocks, and each block has the same lines on both sides. ✓ A diff with only old or only new code has no hidden blocks: its code is not unchanged.
  - ✓ A thread's `data-line` counts lines as the page shows them first: a hidden block is one line. ✓ A thread is never on a hidden block.
  - Do not write the `// ▸ <n> more lines` row yourself. The template writes it.
  - The template shows the row in the accent color. A click (or Enter) on it shows all hidden blocks in all diffs of that file, in the diff viewer and in the plain diff. The page has no control to hide them again.
- Shorten with `// ...` for left-out statements and `/* ... */` for left-out expressions, parameters and types. A shortened literal must not look complete: write `{ endpoint: /* ... */, siteId, root }`, not `{ endpoint, siteId, root }`.
- ✓ No `import` lines and no `export … from` lines.
- The code must not contain `</script`.
- A page comment is a comment that is only on the page, not in the PR. Start each of its lines with `//!`. The template shows `//`, in a dim accent color, with a tooltip that says the comment is not in the code.
- ✓ A page comment never points to other code on the page, or tells where code moved from or to (for example `//! Moved to Deploy (diff above)` or `//! Old side below`). Show that code in a diff in its place: a move diff for moved code.

## Review threads

- ✓ Each thread is in the `figure.diff` of its code, after the scripts:
  ```html
  <div class="thread" data-side="new" data-line="6">
  	<div class="comment" data-author="<login>" data-href="<comment URL>"><script type="text/markdown">
  <the comment Markdown, at column 0>
  </script></div>
  </div>
  ```
  One `.comment` for each comment that you show, in thread order. Take `data-author` and `data-href` from `threads.json`.
- ✓ `data-side` is `old` or `new` (the `side` in `threads.json`). ✓ `data-line` is a line of the shown code on that side, counted from 1 in the shortened code, not in the file. Use the last line of the thread's range, as GitHub does.
- ✓ Keep each comment in GitHub Markdown, as `body` in `threads.json` has it, with the edits that [Review threads](content.md#review-threads) allows. Start its lines at column 0, because Markdown reads an indented line as code. The template renders it as GitHub does: quotes, lists, code blocks, links, and `#123` and `@login` references. It shows raw HTML as text, so cut HTML from the comment (for example a `<details>` block or a badge).
- The template shows the thread under its line (in the diff viewer and in the plain diff), and the author name links to the comment on GitHub.
- The template shows each author's GitHub avatar from the `#avatars` JSON block. The artifact host blocks external images, so `avatars.mjs` writes this block with the avatars as data URIs. Do not write or change it by hand. ✓ The check warns when a comment author has no avatar.

## Charts

- ✓ Each chart is `<div class="chart" data-links='{"<box id>": "<repo path>#L<n>"}'><script type="text/plain" class="dot">digraph { … }</script></div>`, in Graphviz DOT.
- The template draws each chart with Graphviz (@viz-js/viz@3.31.0) in the page colors. Graphviz lays out each arrow label like a box, so labels do not overlap. ✓ `render-charts.mjs` checks this on the rendered chart.
- Top to bottom by default. Add `rankdir=LR` only when top to bottom makes the chart too wide (for example, many long names side by side).
- Write only boxes and arrows: `ID [label="…"]` and `A -> B [label="…"]`. Write `\n` for a line break in a label. ✓ Do not set `shape`, `color`, `fillcolor`, `fontcolor`, `fontname`, `fontsize`, `penwidth` or `bgcolor`: the template sets how boxes and arrows look.
- Box ids are short and uppercase (`API`, `DB`, `UI`).
- `data-links` gives each box its link. ✓ Each id in `data-links` is a box in that chart.
- Link each box that is a code location. Link to a range with `#L<a>-L<b>`.
- A before/after pair is `<div class="chart-pair">` with two `<div>`s. Each `<div>` has `<p class="lede"><b>Before</b></p>` or `<p class="lede"><b>Now</b></p>`, and then its chart. Do not add a note that explains the colors: the labels and the colors already say it. The template puts the two charts side by side when they fit, else one above the other.
  - The Before chart has only the boxes of the old flow, and the Now chart has only the boxes of the new flow. ✓ Do not add a box with only hidden arrows to align the layouts: the reader sees each box as a part of that flow. The one exception is a box that the PR removes from the flow. The Now chart keeps it with `class="removed"` and only hidden arrows (`A -> B [style=invis]`), so that the reader sees what went away, and the box stays in its old place. When its code stays in the repo, say so in its label: `"Session cache\n(checkout no longer uses it)"`.
  - Declare the boxes in the same order in both charts, so that the layouts match. In the Before chart, write each arrow that the PR adds between two boxes of the old flow as `A -> B [style=invis]`.
  - ✓ Give `class="added"` to each arrow and box that the PR adds (in the Now chart), and `class="removed"` to each one that the PR removes (in the Before chart, and each removed box also in the Now chart). An arrow whose label changes is removed in Before and added in Now. Do not mark what does not change. ✓ Use these classes only in a pair.

## Tests

- Tests are `<div class="tests">` with one `<div data-path="<test file>">` for each file, containing `<ul><li data-line="<n>" data-change="added">plain test name</li></ul>`. ✓ `data-line` is the line of the test in the head commit. For a removed test, `data-path` and `data-line` are its path and line at the merge base, as in `removed-tests.txt`. ✓ `data-change` is `added`, `modified` or `removed`. ✓ A renamed test (see [Tests](content.md#tests)) is `modified` and has `data-renamed-from="<path>:<line>"` from its line in `removed-tests.txt`. A test that replaces several removed tests lists all of them, with a space between them. The template adds the file heading (the full path of the file, because many files share a name) and the links, and puts a green `+` (added), an orange `~` (modified) or a red `−` (removed) in place of the bullet, with a tooltip that says which.
- The tests of one `describe` block are one group: `<li class="describe"><span class="describe-name">name of the block</span><ul>…</ul></li>` in the list of the file, with the tests of the block in its `<ul>`. Write the name of the block in words, as a test name, and only in `.describe-name`: each test name in the group leaves it out. A block in a block is a group in the `<ul>` of the outer group. A block with only one shown test still gets its group when the test name needs the block name to make sense. The template shows the name one time and indents the tests below it. ✓ The check warns when test names of one file start with the same `<name>: `.
- The cases of one parameterized test (`it.each`, `test.each`) are one group: `<li class="cases" title="Cases of one test"><ul>…</ul></li>` in the list of the file, with one `<li data-line="<n>" data-change="…">` for each case in its `<ul>`. All the cases have the `data-line` of the test. The template joins them with a bracket on their left and puts no space between them. ✓ Two test names of one file with the same `data-line` are in one group. A test with only one shown case needs no group.
- A test table (see [Tests](content.md#tests)) is a `<table>` in place of the `<ul>`, in the same `<div data-path>`. Put each test name in its own `<td data-line="<n>" data-change="…">`, with the same attributes as the `<li>` and only the name in it. The template then gives the cell the same link and change mark as a list item, and ✓ the check counts it in the same way. The other cells and rows are yours.
- The section heading is "Tests", with no other label.

## Code examples

- Each code example is `<figure class="example" data-lang="<language>">` with one `<script type="text/plain">` that has the code. ✓ It has a `data-lang` and code. It has no `data-path` and no `data-line`, because the code is not in the repo.
- The template highlights it with the diff viewer, in the page themes, with no header, no line numbers and wrapped lines. Before the library loads, it shows the plain code.
- ✓ Each code line is at most 100 columns, with a tab as 2 columns. Use the repo's indentation, and blank lines as [space-around.md](../space-around.md) says.
- ✓ Do not write code as `<pre><code>`: the page then shows it without highlighting.
- The code must not contain `</script`.

## Freeform blocks

- Write plain HTML at the place of the block in the story. Use the template's elements where they fit: `<table>` (in `<div class="table-wrap">` when it can be wider than a phone), `<code>`, `<dfn class="term">` and links.
- When the block needs its own CSS, put one `<style>` element right before the block. Start each selector with a class of the block (`.mode-results td`). Use only the template's color variables (`--ink`, `--muted`, `--rule`, `--accent`, `--accent-soft`, `--add`, `--del`, `--fb-add-bg`, `--fb-del-bg`, `--code-bg`), so that dark mode works, and only the sizes of [Sizes](#sizes).
- Do not change the template's `<style>` block or module script, and add no scripts. The template runs no code for a freeform block, except for the test names of a test table.
- Do not show a state only with color. Also write a word or a symbol (for example ✓ and ✗), with a `title` that says it in words.

## Links

- The PR link in the header opens the PR's conversation.
- The preview link in the sidebar opens the production preview deploy of the PR.
- Diffs link to their first changed line in the PR's "Files changed" tab, so they always show the latest code. Test names link to their line in that tab.
- Comment authors link to their comments on GitHub.
- Chart boxes link to permalinks at `data-head-sha`, with line numbers from that commit. When the PR gets new commits, update `data-head-sha`, the line numbers of diffs, chart boxes and tests, and `.stats`.

## Changing the template

- @pierre/diffs docs: https://diffs.com/llms-full.txt. A web fetch can return only part of it. The `.d.ts` files in the npm package are the full API (`curl` the registry tarball if `npm pack` fails).
- Viz.js API: https://viz-js.com/api/. Graphviz attributes: https://graphviz.org/doc/info/attrs.html. In the rendered SVG, a box is a `g.node` and an arrow with its label is a `g.edge`. Each has a `<title>` (the box id, or `<id>-><id>`), which the template reads and then removes.
- Do not let the artifact host render the charts: it renders `<pre class="mermaid">` with its own Mermaid runtime, and measures the text before the page font loads.
- After a change, run `node --check` on the module script, and `scripts/check.mjs` and `scripts/render-charts.mjs` on a real page.

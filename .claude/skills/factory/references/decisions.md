# Asking the user

Every question goes through `factory ask` so Factory's overview (Cockpit, Ninja and Board) flags that input is needed and links the user straight into this T3 thread, where the full investigation and chat context live. Normally the user answers here in T3 (often with shorthand like `1A, 2B` or in their own words): record every non-merge answer immediately via `factory answer <id> -` with their chosen option text on stdin so Factory clears it and wakes any waiting workflow. Answers can also arrive from the Factory page (`Factory decisions answered on the page:`) or via the MCP server (`[through the MCP]`), which can also save a standing ruling for the repository. A `merge` decision can only be approved on Cockpit, GitHub or through the MCP server, never via `factory answer` from its own thread.

## Blocking or provisional

Most questions are **provisional**: ask, then keep working as if the recommendation were the answer. A blocking question stops the whole issue until the user looks; a provisional one costs at most some rework.

Provisional is for **how** to build it. A question about **whether** to build it, where one answer is to do nothing, is blocking: going on would open a PR for work the user may not want, and they would read the question as an approval the factory did not wait for.

```bash
factory ask --kind question --provisional --question "<one question>" --recommend "<what you will do>" [--option <label>]...
```

A **blocking** question waits. End your turn after asking it, and ask it when nothing else can go on:

| Kind | When |
| --- | --- |
| `plan` | The user approves a plan (step 6 of `SKILL.md`). Recommend `Approve` with `--option Change`; the service attaches the latest plan. |
| `merge` | `factory gate` is blocked by `risk`, or by the `ask` merge setting. Give `--head <sha>`; the options are always Merge and Do not merge. What an answer covers and what to do with it: [review-loop.md](review-loop.md) step 6. |
| `blocked` | Something only the user can give: access, a secret, a broken `factory.config.yaml`, a model this machine does not offer, a provider that refused the run of a stage with no `fallback` (a usage limit with a reset time waits for it instead: `factory wait --on limit`), a step `land-pr` would stop for. With `--round`, whether to go on past the review round budget; its options are Go on and Stop. |
| `question` without `--provisional` | A whether question (above), or a one-way door: a schema, a public API, a data migration, a deletion, money, permissions. |

The service refuses `--provisional` on `plan`, `merge` and `blocked`.

## How to word one

- One question per decision. Questions you can ask now go out together, one `factory ask` each, before you end the turn; the page submits them together and sends their answers back in one message once no blocking question, plan or block is left. An open merge decision holds no answer back. When a revision replaces an earlier open question, pass `--replaces <old-id>` so the stale question leaves `Needs you`.
- `--recommend` and `--option` are short, scannable choice labels (roughly 4 to 14 words): "Keep `total` as an alias for one release", not "Yes" and not a 40-word paragraph. Put the tradeoffs and rationale in `--question` after the question mark, not stuffed into the option text. `--option` lists the alternative answers only, never the recommendation in other words: the service tells another answer from the recommendation by its text, and another answer sends a plan back to be written again.
- The question is the first sentence, ending in its question mark: the page shows it as the headline, and it must be answerable alone. After it, at most two plain sentences on what the answer hangs on: what you found, and what each option costs (include clickable links for any PR or issue you cite, and avoid em dashes or filler). The page shows what was asked, what was built, the checks and the reviews beside the question, so repeat none of them. Never ask what the code, the docs or a command can tell you; look it up.
- The service bounces incomplete `factory ask` calls before they reach Needs you (missing `?` on a question/plan/merge headline, circular recommendations such as "review and decide", multiline or over-240-character labels, or vague linkless references to issue/review material): fix every item in `missing` and submit again.
- After a provisional ask, your message to the user says what is being built meanwhile, and that the answer holds only the merge.
- The service writes every question with its answer, or its recommendation while unanswered, into the plan and implement briefs. Build on a recommendation as part of the change itself, in the commits the change needs anyway.

## End the turn in T3 (1A, 2B quick replies)

Because the user normally clicks through from Factory into this T3 thread to get full context before deciding, end every turn that leaves open blocking decisions with:

1. **Short context summary** (2 to 4 bullets): what you found, current status, and clickable links to the Linear ticket, PR and Factory case.
2. **Numbered choice list** matching the open `factory ask` decisions in order, with lettered options (`A` first for the recommendation):

```markdown
1. <Question headline?>
   - **1A (Recommended):** <recommended option>
   - **1B:** <alternative option>
2. <Second question headline?>
   - **2A (Recommended):** <recommended option>
   - **2B:** <alternative option>

Reply with `1A, 2B` (or your own words).
```

## When the answer comes

1. When the user replies in T3 with shorthand like `1A, 2B` (or freeform words), run `factory status` to inspect the open decision IDs and options, map each code to its option text (ask if any code is ambiguous or does not match an open decision), record every non-merge answer via `factory answer <id> -`, and proceed with the authorized work.
2. `factory status` shows every decision with its answer.
3. For a provisional answer that differs from the recommendation, rework what you built on the guess before anything is merged. The gate stays blocked by `decisions` while any decision has no answer. An answer can arrive while your merge decision waits: when acting on it moves the head, ask the merge again with `--replaces <merge-id>`.

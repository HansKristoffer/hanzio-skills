# PR body

Use this template when creating a PR or rewriting an existing body. Adapted from the [show-me skill](https://github.com/humanlayer/skills/blob/main/plugins/show-me/skills/show-me/SKILL.md) by Dex Horthy (HumanLayer).

For a stacked PR, also read [stacked-prs.md](stacked-prs.md) and put the stack list at the very top.

```markdown
<optional, stacked PRs only: stack list from stacked-prs.md>

<Context: what problem or goal this solves and why it matters, in 1-2 plain sentences. Link the issue or ticket (`Closes #123`, `[ENG-42](<url>)`).>

## How it's solved

- <Short bullet on the approach or key decision>
- <Short bullet on the next piece>

<Optional: smallest visual (diagram, diff-sketch, or tree) when it makes the flow or structure clearer>

## Evidence

- **Before:** <screenshot, video, output, or failing test run>
- **After:** <screenshot, video, output, or passing test run>

## What to watch out for

- **Review focus:** <1-3 tricky spots, assumptions, or decisions worth a closer look (`path/to/file.ts`)>
- **Be aware of:** <edge cases, compatibility notes, or operational impact, if any>
- **Merge danger:** <two-way or one-way> door, <local | module | app | consumers | data> blast radius (<one-line reason when one-way or wide>)

## Before / after merge

**Before merge**
- [ ] <Env var, secret, config, or prerequisite step needed before merging>

**After merge**
- [ ] <Migration, backfill, feature flag flip, or post-deploy check to run>

## Not included

- <Something intentionally left out of this PR and why, or link to the follow-up issue / next PR in the stack>
```

If the repository has a PR template (`.github/pull_request_template.md`, `.github/PULL_REQUEST_TEMPLATE/`, `docs/pull_request_template.md`), it wins: fill its headings and put these sections inside or after them where they fit. Keep anything below that is not ours to drop: closing keywords and issue links (`Closes #12`), a human-written description or reviewer notes, checklists, bot-managed blocks (release notes, preview links, stacked-PR tables). Fold the useful parts of an existing description into the new sections instead of deleting them.

## Language and clarity

- **Casual, direct, easy to scan.** Write so a teammate gets the whole picture in under a minute: plain everyday words, short sentences, active voice. Use the repository's domain terms (`GLOSSARY.md`, `CONTEXT.md`, or equivalent) when it has them.
- **No preambles or AI filler.** Skip openers like "This PR aims to...", em dashes, corporate phrasing, and file-by-file inventories (GitHub already shows the Files Changed tab).
- **Link every reference.** Whenever the body mentions a GitHub issue, PR, Linear ticket, or doc, include both its identifier and a clickable link (`#123`, `[ENG-42](<url>)`).
- **Omit empty sections.** Drop a section or bullet that has nothing real to say (for example, drop **Not included** or **Be aware of** when nothing applies) instead of writing "None" or "N/A".
- **User-focused title.** Follow the repository's commit convention and name the outcome rather than the mechanism: `perf(server): cut websocket frame size by 70%`, not `perf(server): negotiate permessage-deflate on the websocket`.

## Opening (context)

Before the first heading, say in one or two plain sentences what was broken or needed, why it matters, and what this PR does about it: "New threads ignored the default worktree setting, so work landed in the root checkout. Now every new thread picks up the setting." Include the linked issue or ticket right here (`Closes #123`, `Linear: [ENG-42](<url>)`).

## How it's solved

Read the full diff against the base (`gh pr diff`) before writing; this section describes the whole PR, not the last commit.

Start with 2 to 4 short bullets explaining the approach and any non-obvious decision you made (for a tiny fix, one or two bullets is enough). Then add the smallest visual that makes the shape click, when a visual actually helps:

- Logic or an algorithm as pseudocode:

```text
on(save)
  if content is unchanged
    return cached result
  write new content
  return fresh result
```

- Runtime control flow as a call tree:

```text
submitForm
  createSession
    persistPrompt
    launchAgent
  navigateToSession
```

- UI structure as a component tree, with the state and module boundaries that matter:

```text
<SessionPage> (apps/example/src/routes/session.tsx)
  useSessionEvents()
  <SessionToolbar>
    <RunSkillButton> (packages/ui)
```

- File responsibility or a broad refactor as a shallow file tree:

```text
src/
├── commands/       # parses user actions
├── sessions/       # owns session state
└── transport/      # sends API requests
```

- Component interaction, control flow or data flow as Mermaid (GitHub renders it):

```mermaid
sequenceDiagram
    participant User
    participant UI
    participant Daemon
    User->>UI: choose command
    UI->>Daemon: send expanded prompt
    Daemon-->>UI: stream result
```

- A `diff` block when the point is what changes and the surrounding shape already exists. Match the diff to the topic: a component tree, file layout, call tree or control flow.

```diff
 submitForm
   createSession
     persistPrompt
+    expandSkillMention
     launchAgent
-  navigateToSession
+  navigateToSession
+    subscribeToEvents
```

```diff
 src/
 ├── commands/
+│   └── show-me.ts       # expands the slash command
 ├── sessions/
-└── transport.ts
+└── transport/
+    ├── client.ts
+    └── stream.ts
```

- The whole block when most of it is new, when omitted context would hide ownership or order, or when the reader needs a copyable target shape.

Keep only the calls, files, props, states and boundaries a reviewer needs. One visual is usually enough, two at most; skip visuals when the bullets already tell the whole story.

## Evidence

Concrete proof that the change works, as a before and after. Only include what you actually ran or observed; never invent output or describe a run you did not see.

- **Screenshots and videos** are best when the change is visual and the environment can produce them. Upload them with `gh` 2.99 or later: `gh pr edit "$PR" --repo "$REPO" --attach ./after.png --attach ./flow.mp4` (`gh pr create` and `gh pr comment` take `--attach` too). Without a body flag each upload is appended to the existing body; with `--body-file`, an image reference such as `![After](./after.png)` in the body is rewritten to the uploaded asset. A video arrives as a bare `https://github.com/user-attachments/assets/<id>` URL, which plays inline only on a line of its own, so move it under **Evidence** with a second `--body-file` edit. Only these uploads play: a `<video>` tag or a link to an mp4 in the repository, a release or another host shows no player. GitHub takes videos up to 10 MB, or 100 MB when the repository owner pays; re-encode a larger one with ffmpeg first. With an older `gh`, reuse an image the author already attached or link a CI artifact; otherwise fall back to output.
- **Execution** is next best: the exact test that failed before and passes now (as pseudocode or its name), console output, or the failing and passing CI runs for the same check, linked. When a temporary reproduction proved the change and no permanent test cleared the repository's testing bar, write `Tests kept: none` and include the proof.
- **Measurements** for a change made to move a number: a table of the same run on the base and on the head, one row per thing measured, under one line that says what ran (the data, the machine, n and the statistic). Say how both sides were shown to return the same result.
- No evidence available (a docs-only or config-only change): say what was checked, in one line.

End with what was not checked, one line each, when there is any: the other entry point, the client that would not start, the path nobody forced.

Before creating or updating the PR, scan the title, description, quoted output and attached screenshots or videos for secrets and private details.

## What to watch out for

Tell the reviewer where to spend their attention and what could go wrong.

- **Review focus:** point straight to the 1 to 3 places a reviewer should look closely at (a subtle state transition, a trade-off you picked, a permission check, a migration or query) with `path/to/file.ts` so they know where to start. Drop this bullet on small, obvious changes rather than inventing filler.
- **Be aware of:** edge cases, compatibility notes (such as mobile clients still on an older version), or operational impact worth keeping in mind. Leave this bullet out when there are none.
- **Merge danger:**
  - **Door:** two-way if a revert undoes it cleanly; one-way if it cannot be walked back (data migrations or deletions, published packages or releases, external API calls, sent notifications, renamed public contracts other systems depend on). For one-way or high-risk changes, add one line on **how to revert or disable** it (for example, flip a feature flag or run a rollback step).
  - **Blast radius:** one word for the widest scope it can hit (`local`, `module`, `app`, `consumers`, `data`), followed by the concrete ramifications that apply (layout shift, mobile responsiveness, API/package breakage, performance, migration lock time).

## Before / after merge

Include this checklist only when merging requires concrete actions before or after merge, and omit whichever half (`Before merge` or `After merge`) has no items. Leave the whole section out on PRs that deploy cleanly with no manual steps.

- **Before merge:** env vars or secrets to add, external/vendor settings to enable, prerequisite PRs or deploys, or manual approvals needed before hitting merge.
- **After merge:** migrations or backfill scripts to run, feature flags to flip, caches to clear, dependent services to deploy, or metrics/logs to verify after deploy.

## Not included

List what you intentionally decided not to include in this PR and why, one bullet each (for example, "Backfilling historical rows is left to #412" or "UI for editing these rules is in #103"). This saves reviewers from asking whether something was missed. Leave the section out when nothing was deliberately deferred.

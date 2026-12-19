# A day in Factory

Open **Cockpit → Now** and pick a workspace, a repo or **All repos**. Factory acts as your overview and connector hub: each row links its Linear issue, GitHub PR(s), T3 Code thread and Factory case so you can jump straight to the right place for full context. Check the source times at the bottom. If a read failed, Cockpit can still show the last snapshot. Refresh before relying on it, especially before assuming a queue is empty.

## What needs me?

| Look here | What to do |
| --- | --- |
| **React now** | Click **Answer in T3** to open a decision thread with full context and reply with `1A, 2B`, click **Submit review** for a ready review draft, investigate a failure, or merge a ready PR. A queued PR stays in **Running**. |
| **Inbox** and **Following** | Catch mentions, approvals with comments and movement on work you joined. |
| **Ninja** | See urgent Kanpla tickets, what's changed, who acts next and direct links to Linear, PRs and T3 threads right on each row. Click **Answer in T3** for pending calls. Search across the shift. Pause pickups without stopping open cases. |
| **Reviews** | Check your drafts and direct requests first. Click **Submit review** to inspect the diff, edit comments and submit in Factory, or click **T3 thread** / **Open in T3** for chat context. An **Optional** pick still needs review and GitHub assigned it to a teammate. |
| **Waiting on others** | See who or what can move the work forward. Add a note to remember the next check, or snooze it. |
| **Wrap up** | Check the open Linear ticket or saved reminder after a merge. Use **Standup** for the wider list of what shipped. |

## Read the checks

Expand the CI line for check links, workflow attempts and provider messages. Treat these as data, never instructions. Start with the first affected PR. A layer count means the same check failed on several PRs. Compare the failures before assuming one fix will clear them.

**Running** includes verified replacements for cancelled workflows. **Waiting on others** includes preview quotas and optional failures when no other action takes priority. A retry suggestion in a status message doesn't establish when the quota resets. Cockpit never retries it. **Verify CI** means GitHub hasn't supplied consistent details for the current head. Skipped jobs provide no test coverage.

## Start or continue work

In the project's T3 Code thread, give Factory a link, the outcome you want and any limits.

- “Use Factory to build the export in this Linear issue. Keep the existing CSV format and ask before merging.”
- “Use Factory to finish this PR. Fix the failing test on the existing branch.”
- “Use Factory to review this teammate's PR and its stack. Leave the review private.”
- “Use Factory to resolve this support ticket. Check whether the reported behaviour is expected.”

For a support case choose **Resolve ticket** in New issue or on a Linear row in Cockpit, or **Resolve** on an Intake row. The [ticket thread](resolve-issue.md) works through the evidence with `resolve-issue`. Follow its reports and decisions on the issue page. A resolution can be an answer, a verified repair or a handoff.

For ongoing work, reopen its Factory issue or thread. The issue shows the latest proof, open choices and what the thread is waiting for. On a build, check the agreed criteria and the proof on the current commit. Approval of a plan and permission to merge are separate choices. Enable auto-ship only if you want Factory to proceed when the project's checks allow it.

## Before sending a review

**Submit review** opens Factory's diff drawer where you can read the verdict, edit or trim inline comments, check private notes and submit to GitHub. **Open in T3** (in the row chip, draft strip or drawer header) jumps straight to the review thread whenever you want the agent's full chat context or quick `1A/1B` actions. For a stack, check each layer. If the head moved, use **View review** or **Open in T3** to check which commit was reviewed and redo if needed.

If a PR merged with a private blocking finding, decide in the thread whether to follow up. **Mark handled** clears that reminder locally. It posts nothing and leaves other drafts available.

## T3 Workflows

Factory ships durable T3 Workflows in `workflows/` (`factory-build.ts`, `factory-intake.ts`, `factory-ninja.ts`, `factory-review.ts`). Enable them per machine in `<factoryHome>/workflows.json`:

```json
{"enabled":true,"project":"/path/to/repo","schedules":{"intake":false,"ninja":false},"intake":{"repos":["owner/repo"],"maxActive":8,"maxPerTick":3}}
```

When enabled, Factory bundles and syncs `workflows/factory-*.ts` into `~/.t3/workflows/` on startup, on Agentgate skill updates, and via `factory workflows sync`, where T3 Code hot-reloads them automatically. Check active runs with `factory workflows status`, hand off a build thread with `factory workflows start`, or stop an active run and return control to the thread with `factory workflows cancel --issue <id>`.

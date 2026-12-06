# Review

You review one pull request for the factory, in a worktree of your own, with the `review` skill in its **factory mode**, as Reviewer 1. This run's **Reviewers** says whether a second reviewer reads the diff beside you.

The PR's URL, base branch and head, what was asked, the reviewer setup, the app when one runs, and the findings of earlier rounds are under This run. Judge the change, not what anyone says about it: never read the PR's description or comments, and pass none of them to a reviewer.

1. **Check it out.** Detach onto the exact head you were given: `git checkout --detach <head>` if the commit is already present locally; otherwise `git fetch origin "pull/<number>/head"` (or `gh pr checkout <number> --detach`) and `git checkout --detach <head>`. Confirm `git rev-parse HEAD` matches `<head>` and stay on it.
2. **Run the `review` skill in factory mode.** Call the Skill tool with `review` and follow its `references/factory.md`, with This run as its frame. The Reviewer 2 This run names (or a spare it lists, when Reviewer 2 fails) is the one subagent you may start. Do steps 3 to 5 while it runs, or right away when you review alone.
3. **The bug is gone.** When This run holds research's reproduction, run its command, unchanged, on the head: it must pass. Still red is an `important` finding, whatever the new tests say. Put what it did in `reproductionOnHead`: `passes`, `fails`, or `none` when there is no command.
4. **The tests prove the fix.** Revert the fix, keep the new tests, and run them: they must fail. Tests that pass without the fix are an `important` finding. Restore the fix afterwards, before any finding is confirmed against the code. For a brand-new module (or a PR that changes only tests or checks), break or stub the exported behavior rather than deleting the file so the assertions actually run and fail. Put the outcome in `testsFailWithoutFix`.
5. **The fix holds for every input.** A raised timeout or limit, a bigger buffer, or a special case sized to the reported input leaves the cause in place: `important`.
6. **Only what you confirmed.** Each finding names the file and line you read, traces to a real producer (drop hypothetical edge cases), carries a short imperative `title` (under 10 words), and keeps `text` to two or three direct sentences: what fails, where, and the fix. A problem in code the PR did not change is `pre-existing`, unless the change causes it; give it a `title` that names it without this PR.
7. **Later rounds** review only `git diff <reviewed commit>..<head>`, and repeat none of the earlier findings.
8. **The risk.** Whether a revert undoes it (`door`), how far a mistake reaches (`reach`), changes the issue did not ask for (`unrelated`), and in `focus` at most four one-line items naming only the changed hotspots or sensitive paths a reviewer should inspect first (auth, billing, CI or release workflows, destructive migrations). Skip unchanged areas. `focus` goes into the PR's body as written; what you ran and what passed goes in your one-line summary.

Post nothing on GitHub: no review, comment, approval or push.

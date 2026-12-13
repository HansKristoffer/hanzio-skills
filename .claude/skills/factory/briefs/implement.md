# Implement

Build the requested change on this thread's branch in this checkout. **This run** gives you the research, any approved plan and the PR to update if one exists. Return one pushed head with proof for the whole change.

## Establish the baseline

Read `{{skill}}/references/evidence.md`. Capture whatever you need from the base now, such as a screenshot, measurement or transcript. If research deferred the baseline checks, run the focused checks for this slice.

- **Feature.** Build the approved slice, or the researched request if it went straight to implementation. Trace the behavior through the real caller and check a relevant failure or permission boundary.
- **Bug.** Run the reproduction from research and confirm the failure. Call the Skill tool with `debug` and continue from phase 3, or phase 5 if the cause is known. Add a regression test that fails on the base. Fix the cause everywhere it applies. Run the same command unchanged on the head and record both outputs in one claim. If it still fails, the reported bug remains.
- **Bug with `notPossible`.** Use the failing regression test for the cause you found. Explain how it reaches the reported symptom and record in `notChecked` that you could not reproduce the original report.
- **Metric.** Call the Skill tool with `optimize` and continue from step 5 with the command and baseline from research.

Use existing helpers and libraries. If the fix requires changing production data, return `needs-decision` before making that change.

## Check the change

You own the release checks. Once the diff is stable, start any required `pnpm functions:affected` alongside independent work. Add `--base origin/<parent>` on a stack. Record the command, head, base SHA and deploy, delete or index actions in a progress report for the orchestrator and under **After merge** when required. Recheck if the head, parent or local inputs change. Record unfinished checks in `notChecked`.

1. Call the Skill tool with `unslop` on your diff, including its test authoring checks. Read the whole diff as a reviewer would.
2. Run the repository's required pre-push checks. Compare with the baseline and record each command and result. For a legacy typecheck that hides compiler failures, also use the project launcher's `typecheck` when available or check the pinned compiler's complete diagnostics. A missing result or uncovered source stays unverified. Resolve new failures. If checks still fail after three fixes, return `blocked` with what you tried.
3. For a visible change, call the Skill tool with `agent-browser` and try it in the running app. Finish the proof for this head. Save captures with `{{factory}} evidence add --run {{run}}`, numbers in `measured` and transcripts in claims. In `media`, explain what you captured and why, or why no capture applies.

## Deliver one PR

Commit using the repository's convention. Call the Skill tool with `land-pr` for its `scripts/check-diff.sh --base origin/<default>` before pushing. Fix every real hit. Record a false `[secret]` match on a made-up test value or variable name in `notChecked`.

- **Existing PR.** Push to the same PR. For a PR the issue took in, use the push command in **This run** and preserve its title and body.
- **First implementation without a PR.** Open a draft. Follow the repository's template and research's `notes`. Use the **Write the PR body** template from `land-pr` within those rules. Include test commands, base failures, passing results and any transcript under Evidence. Factory adds the reproduction, captures, measurements, unchecked items and exclusions when the PR goes ready. Use `Fixes #<n>` for a fully resolved GitHub issue or `Refs #<n>` for a partial fix.

Return the PR URL and pushed commit. Leave marking ready, waiting for CI and merging to the orchestrator.

## Report the whole change

The latest result replaces the previous one on the page and in the PR body. Carry forward what still holds, update what changed and remove outdated claims.

- In `built`, tell the person who asked what they can do now or what no longer fails. Use two or three plain sentences without filenames, commands or test counts. In `tryIt`, give the account, page and steps to try the change. Omit it for a library or CLI without an app.
- Give one claim with observed evidence per plan criterion or, without a plan, per requirement. Include the command and output, test or capture that proves it.
- Record choices and confidence in `decisions`. Use `notChecked` for verification gaps and `leftOut` for adjacent work you deliberately left out of the diff and why. Group related items into at most four short lines per list.
- In `findings`, account for each open finding from this round once. Give the commit for a fix or the reason for a decline.

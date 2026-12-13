# Waiting without a PR watcher

Run [wait-for-checks.sh](../scripts/wait-for-checks.sh) once for the verified PR and head. `SKILL_DIR` is the skill root. Use a background command only on hosts that wake you on completion. Otherwise run it in the foreground with a timeout below the tool limit, for example `--timeout 540` for a 10-minute limit. On exit 3, resume within the remaining budget.

```bash
bash "$SKILL_DIR/scripts/wait-for-checks.sh" "$PR" --repo "$REPO" --sha "$HEAD_SHA"
```

The script waits until every check on the pinned head has finished, then prints each check's result and the PR's mergeability. It exits 0 when the checks finished (failures are in the output) or the PR is closed or merged, 2 when the head moved, 3 on timeout (default 60 minutes), 4 when the GitHub CLI fails three times in a row, and 5 when no checks appeared within five minutes. It already covers the cases hand-written loops get wrong: an empty check list right after a push, a stale head, and CLI errors that read as success.

Exit 4, or a PR watcher that stops because it could not read the PR, is often GitHub's GraphQL rate limit rather than authentication: check `gh api rate_limit --jq .resources.graphql`. `gh pr view`, `gh pr checks` and `gh pr create` all spend GraphQL, and every watcher on the account shares that limit. REST has its own limit and usually still has room: read the PR with `gh api "repos/$REPO/pulls/$PR"`, its checks with `gh api "repos/$REPO/commits/$HEAD_SHA/check-runs"`, and open a PR with `gh api "repos/$REPO/pulls" -f title=<title> -f head=<branch> -f base=<base> -F body=@<file>`. Wait for the GraphQL `reset` time with one background command before you start the script or the watcher again.

After a rerun, pin the new attempt. A rerun keeps the head and usually ends in the same state the watcher already reported, so a second failure of the same check can wake nobody. Pass the run and the attempt the rerun starts (the current attempt plus one): `--run "$RUN_ID" --attempt "$NEXT_ATTEMPT"`. Without them the script returns at once, because the PR still shows the old attempt's failure until the new one registers.

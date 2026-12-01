# Write the review

Two people read it: the author, who needs to know what to change and whether they must, and the user, under whose name it is posted. Write in the language and with the labels of the **house style** from the frame. The defaults below apply where the repository has none.

## Tone and language

- **Casual, direct teammate voice.** Write the way a helpful teammate writes on a PR: plain everyday words, short sentences, active voice. Talk about the code ("this", "we"), never lecture the author.
- **Easy to scan.** Lead with what breaks or what you are asking, not background buildup. Break dense thoughts into separate short sentences instead of long clauses.
- **No AI tells or stiff review-speak.** Avoid em dashes, sycophancy ("Great catch!", "Nice work overall!"), stiff openers ("It is worth noting that", "Consider ensuring that"), and vague commands ("Refactor this for clarity", "Add more tests"). Say the concrete thing instead.
- **Clickable references.** Whenever a comment or the summary cites a GitHub issue, PR, Linear ticket, or decision doc, include both its identifier and a clickable link (`[#123](<url>)`, `[ENG-42](<url>)`) so the author can open it in one click.

## An inline comment

Four parts, in this order:

1. **Label.** The finding's kind in bold, from the Kinds table in [reviewer.md](reviewer.md): `**issue:**`, `**suggestion:**`, `**question:**`, `**chore:**`, `**thought:**`, `**nitpick:**`, `**praise:**`. An issue, suggestion, question or chore that does not block says so: `**suggestion (non-blocking):**`. A non-blocking issue is a pre-existing bug the diff did not cause: `**issue (non-blocking):** Not a regression: ...`. The label tells the author what the merge waits for.
2. **Claim.** One sentence in the present tense that says what happens. State it as fact when you ran, clicked through or traced it, and open with "If I read this right," when one step rests on reading alone.
3. **Example.** A line starting `Example:` with a concrete input, its values, and what the user or the system gets. For a finding the browser reproduced, the example is what you clicked, as whom, and what was saved or shown.
4. **Ask.** The smallest change that closes it. Phrase it as a question when the author may know something you cannot see ("Is that intended?", "Could this use `formatMoney` from `lib/money.ts`?").

```md
**issue:** A booking that crosses midnight is counted on both days, so the daily total is too high.

Example: a booking from 23:30 to 00:30 adds 60 minutes to Monday and 60 to Tuesday. The report then shows 120 minutes for a one-hour booking.

`splitByDay` in `lib/bookings/split.ts` already cuts a booking at midnight. Could `sumMinutes` take its output?
```

```md
**suggestion (non-blocking):** The new test only asserts the message.

Changing `>=` to `>` in `isDue` keeps every test green. A case at exactly the due time would close it.
```

```md
**question:** `status` can now be `archived`, and the mobile app released today reads this response.

Its list filters on `status === "active" || status === "paused"`, so an archived item disappears there with no way to restore it. Is that the intent until the app update ships, or should the API hold `archived` back from older clients?
```

How the good ones read:

- **Two to six sentences.** A design issue can take more; lead it with the consequence.
- **Quote code from elsewhere only.** GitHub shows the anchored lines, so quote the other place: the reader that breaks, the helper that exists.
- **Tests: name the mutation.** "Changing X to Y keeps every test green" turns "add more tests" into one assertion.
- **Cite the source of a requirement**: the ticket, the decision record with its section, the rule file. The author then checks a source instead of weighing an opinion.
- **Say what it is not.** "Not a regression: `main` does the same." "Not reachable today, since only the import writes this field; the trap is the next writer." "Not blocking."
- **Say what you ran**, and what you did not.
- **Give the reason in the same sentence as the request.** "Remove" gives the author nothing to weigh; "this has no caller since the list moved to the API, so it can go" does.
- **Write about the code**, with "this" and "we".
- **Name the bug class when it repeats.** Put every affected `file:line` in one comment so the author fixes the whole class in one pass instead of hitting it again on re-review.
- **Offer the follow-up** when the fix is larger than the PR: "fine as a follow-up ticket".
- **A `suggestion` block only when the fix replaces exactly the anchored lines** and you checked it against the code around them. It is applied with one click.
- **Praise is one specific sentence**, at most two in a review.

## The summary

```md
> [!NOTE]
> 🤖 **<model> reviewing on behalf of <login>**

**Recommendation: request changes.** <The one reason, in a sentence.>

<What the change does, in one or two sentences of your own.>

**The ask**
- met: <short plain requirement> (`path:line`)
- partial: <short plain requirement>: <the part that is absent>
- missing: <short plain requirement>

**Blocking**
- <claim> (`path:line`)

**Checked**
- <what was run or traced, with its result>
- Browser: <the scenarios clicked through as which user, with the result, and where the captures are>

**Not checked / what CI could miss**
- <what was out of reach, or what green automated checks still do not prove>
- <a skipped browser step, in one line with its reason>

**After merge**
- <a deploy order, a migration to run, sensitive paths touched (auth, billing, CI/release), or a number to watch>

<sub>Read independently by Claude Opus 5.5 and Gemini 4 Neon. Each comment was confirmed against <short sha> by <model>.</sub>
```

- The recommendation comes first, with its reason. `<model>` is the model the harness reports, and `<login>` is `gh api user --jq .login`. If the PR is headed in the wrong direction (solves the wrong problem, contradicts a decision, or duplicates an existing system), call that out right after the recommendation before line-level details so the author can pivot early.
- The second paragraph shows the author that the change was understood, in plain words. When it differs from the PR's description, that difference is the first finding.
- Under **The ask**, summarize each requirement plainly in a few words and link the source ticket or issue, rather than pasting long verbatim blocks.
- Keep the summary short and conversational so the author gets the verdict and key points in 20 seconds, not an audit report. Call out sensitive paths touched (auth, billing, CI or release workflows) clearly so a human reviewer notices them immediately. Leave out a section with nothing in it. **Checked** always has content: it is the whole value of a review with no findings.
- **Still open** replaces **Blocking** in a re-review, with a link to each thread.
- The footer names the reviewers that ran. A missing one is named as missing.

Before saving, read every comment and the summary, quotes included, for secrets and private details.

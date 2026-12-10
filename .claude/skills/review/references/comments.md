# Write the review

The review is written to the author: what to change, whether they must, and what they can skip. It is posted under the user's login, so it says only what the user would say to the author's face. Your report to the user (how you checked it, why you trust it, what you dropped) goes in your chat reply, never in the review. Write in the language and with the labels of the **house style** from the frame. The defaults below apply where the repository has none.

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
- **Say what it is not.** "Not a regression: `main` does the same." "Only affects users with the new flag on." "Not blocking."
- **Do the legwork before asking.** Never push verification homework onto the author. When a `question` survives because real data or external behavior cannot be verified from the repository, state in one clause what you already checked (writers, schemas, callers) so the author can answer directly without re-investigating.
- **Keep the comment count tight.** Every comment spends the author's attention. Cut speculative "what if" notes, optional polish, and hedged non-blockers: if you are tempted to end with "not harmful today" or "fine to leave as is", drop the comment instead.
- **Say what you ran**, and what you did not.
- **Give the reason in the same sentence as the request.** "Remove" gives the author nothing to weigh; "this has no caller since the list moved to the API, so it can go" does.
- **Name the bug class when it repeats.** Put every affected `file:line` in one comment so the author fixes the whole class in one pass instead of hitting it again on re-review.
- **Offer the follow-up** when the fix is larger than the PR: "fine as a follow-up ticket".
- **Prefer a `suggestion` block** whenever a small fix replaces the anchored lines cleanly and you verified it against surrounding code, so the author can apply it in one click.
- **Praise is one specific sentence**, at most two in a review.

## The summary

Match the summary's weight to the verdict. Write it to the author, as the teammate who read their PR: "you" and "your change", a verdict they can act on, and only what they would miss without it. Your evidence for the verdict belongs in the chat reply: the call paths you traced to convince yourself, which ticket items are already on `main`, the full verification log (per-thread outcomes, exact test commands, seeded browser fixtures) and dropped or merged reviewer findings.

Test each sentence by asking whether the author does anything with it. "I traced the count through `loadPending`, the same call the update uses, so the number matches" tells the user why you approved; the author wrote that code and learns nothing. "Tried a double-clicked delete in the browser: one delete, and the toast shows" saves them a manual check, so it stays.

```md
<!-- Reads as a report to the user -->
**Recommendation: approve.** I ran the seed locally and clicked through a double-clicked delete. The count uses the same `loadPending` call as the update function from #120, so the number shown matches. Items 6 to 10 of the ticket are already on main through that function. One non-blocking question inline.

<!-- Written to the author -->
**Good to merge.** Tried a double-clicked delete in the browser: it deletes once and lands on the list with the toast. One non-blocking question inline about modules the form hides, so take it or leave it.
```

### Approving (first round or re-review)

Keep an approval brief: one or two sentences, plus at most one short bullet each for `Still open (non-blocking)`, `Not checked`, or `After merge` when applicable. Omit any bullet that has nothing to say; a clean approval is just the opening sentences and the footer.

```md
**Good to merge.** <One or two sentences to the author: on round 1, what you tried that they would otherwise check by hand; on a re-review, that their fixes for the earlier blockers hold. Mention any non-blocking inline comments in a short phrase, so they know they can skip them.>

- **Still open (non-blocking):** <only if an earlier thread remains open, linked>
- **Not checked:** <only if a material risk or browser pass was skipped, one line; if browser verification was skipped, say so explicitly with the blocker and command tried>
- **After merge:** <only if there is a deploy order, migration, or sensitive path to watch, one line>

<sub>Read independently by Claude Fable 5.2 and Gemini 4 Neon, confirmed against <short sha>.</sub><br>
<sub>*Via <model> on behalf of <login>*</sub>
```

### Requesting changes or commenting

```md
**Needs changes before merge.** <The one reason, in a sentence.> (On a comment review: **One question before this can merge.** <The question, in a sentence.>)

<What your change does, in one or two sentences of your own, so the author sees it was understood. Omit on a re-review unless the scope changed.>

**Blocking**
- <claim> (`path:line`)

**The ask**
- met: <short plain requirement> (`path:line`)
- partial: <short plain requirement>: <the part that is absent>
- missing: <short plain requirement>

**Checked**
- <what was run or traced, with its result>
- Browser: <what was tested as which user, and the bugs found; on a posted review, a link to the captures comment>

**Not checked / what CI could miss**
- <what was out of reach, or what green automated checks still do not prove>
- <if browser verification was skipped, state explicitly that it was skipped, naming the exact blocker and command tried>

**After merge**
- <a deploy order, a migration to run, sensitive paths touched (auth, billing, CI/release), or a number to watch>

<sub>Read independently by Claude Fable 5.2 and Gemini 4 Neon, confirmed against <short sha>.</sub><br>
<sub>*Via <model> on behalf of <login>*</sub>
```

### Summary rules (all verdicts)

- `<model>` is the model the harness reports, and `<login>` is `gh api user --jq .login`.
- The verdict comes first, with its reason, in words the author acts on ("Good to merge", "Needs changes before merge"), not a recommendation to the user. If the PR is headed in the wrong direction (solves the wrong problem, contradicts a decision, or duplicates an existing system), call that out right after the verdict before line-level details so the author can pivot early. When several comments stem from one structural design trade-off, list the two or three core design axes right after the verdict and suggest reading all comments before editing.
- When a confirmed blocking defect is already raised in an unresolved automated-bot thread, skip a duplicate inline comment and list it under **Blocking** with a link to the bot thread and any sharper evidence.
- On one-off data-repair or workaround scripts, ask (non-blocking) whether a follow-up ticket tracks the underlying bug or whether operators have a runbook for reusing it.
- On round 1 of a request-changes or comment review, the second paragraph shows the author that the change was understood, in plain words (when it differs from the PR's description, that difference is the first finding); under **The ask**, summarize each requirement plainly in a few words and link the source ticket or issue.
- On a re-review, **Still open** replaces **Blocking** for unresolved earlier threads (with links), paired with any new blockers; omit resolved threads, omit **The ask** unless a requirement is still `partial` or `missing`, and note a rebase or force push in one short phrase rather than walking through each commit.
- Leave out any section with nothing in it. Keep **Checked** concise (one to three short bullets, or folded into the opening sentence on an approval).
- The footer names the reviewers that ran, the reviewed `<short sha>`, and `Via <model> on behalf of <login>`. Name a missing reviewer as missing.

Before saving, read every comment and the summary, quotes included, for secrets and private details.

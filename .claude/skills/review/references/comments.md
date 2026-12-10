# Write the review

The review is written to the author: what to change, whether they must, and what they can skip. It is posted under the user's login, so it says only what the user would type to a teammate. Your report to the user (how you checked it, why you trust it, what you dropped) goes in your chat reply, never in the review. Write in the language and with the labels of the **house style** from the frame. The defaults below apply where the repository has none.

## Tone and language

- **Short, warm teammate voice.** Write the way you would type on a teammate's PR: plain everyday words, short sentences, active voice, and natural first person ("I think", "I tried", "could we", "mind if we") when it fits. A brief, specific acknowledgment ("Nice clean split", "Looks good") is welcome when genuine. Keep it direct and grounded, without filler openers, vague commands, or em dashes.
- **Easy to scan.** Lead with what breaks or what you are asking, not background buildup. Break dense thoughts into short sentences instead of long clauses.
- **Clickable references.** Whenever a comment or the summary cites a GitHub issue, PR, Linear ticket, or decision doc, include both its identifier and a clickable link (`[#123](<url>)`, `[ENG-42](<url>)`) so the author can open it in one click.

## An inline comment

Keep routine suggestions, chores, and nitpicks to **one to three short sentences** (roughly 25 to 60 words). Longer comments belong to multi-step bugs or real design issues.

1. **Label.** The finding's kind in bold, from the Kinds table in [reviewer.md](reviewer.md) (or the repository's house-style labels): `**issue:**`, `**suggestion:**`, `**question:**`, `**chore:**`, `**thought:**`, `**nitpick:**`, `**praise:**`. A non-blocking issue, suggestion, question, or chore says so (`**suggestion (non-blocking):**`; a pre-existing bug opens with `**issue (non-blocking):** Not a regression: ...`).
2. **Point and ask.** State what happens in the present tense (open with "If I read this right," when one step rests on reading alone), and pair it with the smallest change that closes it. Phrase it as a question when the author may know something you cannot see ("Is that intended?", "Could we reuse `formatMoney` from `lib/money.ts`?"). Whenever a small fix replaces the anchored lines cleanly and you verified it against surrounding code, attach a clickable ````suggestion```` block so the author can apply it in one click.
3. **Example (only when non-obvious).** Add a short `Example:` line with concrete values or browser clicks only when the bug takes several steps or hidden state to see. Skip `Example:` whenever the anchored diff lines already make the point clear.

````md
**suggestion (non-blocking):** I think we should disable this while another save is in flight too, like the publish button above. Otherwise you can open the confirm dialog on an optimistic update before the server settles.

```suggestion
          <Button
            variant="ghost"
            icon={faCheck}
            disabled={isSaving}
```
````

```md
**issue:** A booking that crosses midnight gets counted on both days, so the daily total is double-counted.

Example: 23:30 to 00:30 adds 60 minutes to Monday and 60 to Tuesday (120 minutes total).

`splitByDay` in `lib/bookings/split.ts` already splits at midnight. Could `sumMinutes` take its output?
```

```md
**question:** `status` can now be `archived`, and the released mobile app filters on `status === "active" || status === "paused"`.

Is hiding archived items there intended until the app update ships, or should the API hold `archived` back from older clients?
```

How the good ones read:

- **Short by default.** Aim for 1 to 3 sentences on suggestions, questions, and chores; save multi-paragraph comments for real blocking bugs or design trade-offs.
- **Quote code from elsewhere only.** GitHub shows the anchored lines, so name or quote only the other place: the reader that breaks, the helper that exists.
- **Tests: name the mutation concisely.** One sentence ("Changing `>=` to `>` in `isDue` keeps the tests green; a case right at the due time would catch it") beats a long spec walk-through.
- **Cite the source of a requirement**: the ticket, the decision record with its section, or the rule file.
- **Say what it is not.** "Not a regression: `main` does the same." "Only affects users with the flag on."
- **Do the legwork before asking.** Never push verification homework onto the author. When a `question` survives because real data or external behavior cannot be verified from the repository, note in one clause what you already checked so they can answer in one line.
- **Keep the comment count tight.** Every comment spends the author's attention. On an approval, keep at most two or three high-value non-blocking comments. Cut optional polish, hedged notes ("not harmful today", "fine to leave as is"), and any nitpick you would not pause a teammate to type yourself.
- **Give the reason in the same sentence as the ask.** "No callers left since the list moved to the API, so this can go" gives the author everything they need.
- **Name the bug class when it repeats.** Put every affected `file:line` in one comment so the author fixes the whole class in one pass.
- **Offer the follow-up** when the fix is larger than the PR: "fine as a follow-up".
- **Praise is one specific sentence**, at most two in a review.

## The summary

Match the summary's weight to the verdict. Write it to the author as a teammate ("you", "your", "I"): a clear verdict they can act on, and only what they would miss without it. Keep your full verification log (traced call paths, satisfied `met` requirements, exact test commands, seeded browser fixtures, resolved earlier threads, and dropped reviewer findings) in your chat reply, never on GitHub.

Test each sentence by asking whether the author learns or does something from it. "I traced the count through `loadPending`, the same call the update uses, so the number matches" explains your confidence to the user; the author wrote that code and learns nothing. "I tried a double-clicked delete locally: one delete, and the toast shows" saves them a manual check, so it stays.

### Approving (first round or re-review)

Keep an approval short: **one or two natural sentences** (roughly 25 to 55 words), plus at most one short bullet each for `Still open (non-blocking)`, `Not checked`, or `After merge` when applicable. Vary the opener naturally ("Looks good.", "Good to merge.", "Nice clean cleanup, good to merge.") instead of repeating one canned phrase. Omit any bullet that has nothing to say.

```md
Looks good, good to merge. I tried a double-clicked delete locally and it deletes once and lands on the list with the toast. Left one small non-blocking question inline about hidden modules, your call.
```

With optional bullets only when needed:

```md
Good to merge. The fixes from round 1 hold.

- **Still open (non-blocking):** <only if an earlier thread stays open, linked>
- **Not checked:** <only if a material risk or browser pass was skipped, one line with the exact blocker and command tried>
- **After merge:** <only if there is a deploy order, migration, or sensitive path to watch, one line>
```

### Requesting changes or commenting

Keep it compact so the author sees the blocker in ten seconds instead of reading a status report. Lead with the verdict and the main reason in one or two plain sentences. Skip re-summarizing what the PR does back to the author, skip listing `met` acceptance criteria they already know they built, and let the inline threads carry the line-by-line detail.

```md
Needs one fix before merge: demoting a member leaves `canApprove` on, and admins can't turn it off once `canEdit` is false (`src/api/members.ts:142`).

- **Missing from [ENG-42](<url>):** <only `partial` or `missing` requirements, omit if all met>
- **Not checked:** <only material gaps or a skipped browser pass with the exact blocker and command tried>
- **After merge:** <only deploy order, migration, or sensitive path to watch>
```

When there are multiple blockers (or a confirmed unresolved bot blocker not duplicated inline), list them in one short bullet each right after the opening sentence:

```md
Needs a couple of fixes before merge:

- Paused subscriptions match the same status filter, so paused seats get renewed and billed (`src/billing/findPaused.ts:18`)
- Items past the cutoff save empty yet report `restored` (`src/billing/restoreItems.ts:76`)
- **Not checked:** not run against seeded data; the legacy export path with `ownerId: null` wasn't checked.
```

### Re-review (round 2+)

Keep re-reviews even shorter: one sentence confirming what held (or naming the single blocker still open, linked), plus any new blocker. Omit resolved threads, omit `The ask` unless something is still missing, and name a rebase or force push in one short phrase.

```md
Good to merge. Your fixes for `role` preservation and the modal reset hold, and the dialog wrapper is in `components/modals/`.

- **Still open (non-blocking):** The bot's workspace-switch note on `ProjectModal.tsx:94` looks worth checking too.
```

### Attribution footer

Pass the single-line attribution footer in `review.json`'s `"footer"` field (so `post-review.py` appends it cleanly at the very bottom, even when loose comments move into the summary, and never duplicates it):

- Two-model review: `<sub>*Reviewed with Claude Fable 5.2 & Gemini 4 Neon at <short sha> · via <model> on behalf of <login>*</sub>`
- Single-model review (fast path or one reviewer unavailable): `<sub>*Reviewed with <reviewer model> at <short sha> on behalf of <login>*</sub>` (add `, <other reviewer> skipped` only when a second reviewer failed to start on a full review)

`<model>` is the human-readable model name the harness reports, and `<login>` is `gh api user --jq .login`. If `"footer"` is omitted and the body has no attribution line, `post-review.py` appends `<sub>*Via <model> on behalf of <login>*</sub>` automatically.

### Summary rules (all verdicts)

- Lead with the verdict and its reason in words the author acts on (not "Recommendation: ..."). If the PR is headed in the wrong direction (solves the wrong problem, contradicts a decision, or duplicates an existing system), call that out in the opening sentence before any detail so the author can pivot early. When several comments share one structural design trade-off, name the two or three design axes up front and suggest reading all comments before editing.
- When a confirmed blocking defect is already raised in an unresolved automated-bot thread, skip a duplicate inline comment and list it in the summary's blocker bullets with a link to the bot thread and any sharper evidence.
- On one-off data-repair or workaround scripts, ask (non-blocking) whether a follow-up ticket tracks the underlying bug or whether operators have a runbook for reusing it.
- Only include a brief browser/check note in the summary when it saves the author a manual verification step (what you clicked through and observed; on a posted review with uploaded captures, link the captures comment URL there) or calls out a material gap/skipped browser pass. Move full test output, file traces, and per-thread ledgers to your chat reply.
- Leave out any bullet that has nothing to say.

Before saving, read every comment and the summary, quotes included, for secrets and private details.

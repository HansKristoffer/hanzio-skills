# Issues

### Title

State the concrete outcome, desired invariant, or specific bug mechanism and impact so a reader scanning a board knows what changes without opening the ticket.

- Feature or fix outcome: *"A tax rule's scope can be saved as a whole location without listing its user groups"*, *"Every open support ticket with a priority gets an SLA, even when intake fails"*.
- Bug with mechanism and impact: *"Order lines store the daily label instead of the product name, changing Product Name in sales exports"*.
- Concrete refactor: *"Split the checkout eligibility gate into per-capability checks"*.
- Avoid vague titles ("Fix bug", "Improve performance", "Update settings") or raw error dumps.

### Description by kind

Pick the shape that matches the issue (or adapt to the team's template). Omit any section that does not apply; never leave empty headings.

**Product or feature**
- **What:** one or two plain sentences on what users will be able to do or see differently.
- **Why:** who it is for and the problem it solves, or what breaks if we skip it.
- **Done when:** a `- [ ]` checklist anyone can verify without asking the author (observable behaviors, edge cases, fallbacks).
- **Designs:** link or embed final designs (omit if no UI changes; label prototypes clearly as prototypes that may change).
- **Not doing:** explicit scope boundaries with links to follow-up issues, so nobody overbuilds or wonders why related work was skipped.
- **Notes:** approach, links to PRs/ADRs/issues, open questions with options, and dated decisions (such as `(12 Nov)`) so settled calls stay distinct from open ones.

**Technical, refactor, or infra**
- **What:** what changes in the system, in one or two sentences.
- **Why:** what gets safer, faster, cleaner, or cheaper, and what happens if we do not do it.
- **Done when:** the test, alert, schema check, metric, or zero-behavior-change bar that proves it.
- **Notes:** affected files or symbols, rollout or deploy requirements, live data counts if checked, and known limits.

**Bug, incident, or investigation**
- **What's wrong:** plain description of current versus expected behavior, plus exact trigger or repro steps.
- **Who's affected:** scope (one customer versus all), concrete IDs (partner, location, module, order, user), whether a customer is waiting, and what they were told if known.
- **Evidence:** concrete counts, timestamps, examples, error text, screenshots or recordings, and the PR or commit that introduced it if known.
- **Checked and not checked:** list what was verified and explicitly name what was *not* checked so the next person neither repeats work nor assumes something was ruled out.
- **Open decisions** (when the fix is a trade-off): lay out the real options, trade-offs, and our recommendation using [Decisions and questions](../SKILL.md#decisions-and-questions).

**Research or spike**
- **What:** the specific question to answer.
- **Why:** the decision waiting on the answer.
- **Done when:** the concrete output (a decision, an ADR, or follow-up issues).
- **Notes:** what is already known, links, and who to ask.

### Linear-native habits

- **Collapsible technical details.** For mixed-audience issues, place long file lists, audit inventories, or agent-only implementation details inside a Linear collapsible block:
  ```markdown
  >>> Technical notes
  ...
  >>>
  ```
- **Major rewrites.** Preserve prior decisions and links. A separate history comment needs permission to post.

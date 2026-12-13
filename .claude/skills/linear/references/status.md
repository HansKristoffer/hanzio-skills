# Project and initiative status updates

Write for cross-functional readers (PMs, leadership, support, adjacent teams). Translate engineering activity into user outcomes, rollout state, and concrete numbers.

- **Pick an honest health (`onTrack`, `atRisk`, `offTrack`).** Make the body explain the health right away. For `atRisk` or `offTrack`, name what slipped or is blocked, the impact, and what unblocks it.
- **Lead with current state.** Start with what is live right now (including feature-flag or rollout status, such as *"live behind a flag for dev only, not enabled for customers yet"* or *"shipped in v1.12.0"*) or the one-line summary of the period.
- **Include only the sections that apply** (never leave empty headings):
  - **Current state / What progressed:** grouped by theme or stream with bold lead-ins, concrete metrics (compact markdown tables work well for multi-stream or severity counts), and clickable links to key issues, PRs, or docs.
  - **What's next / In the pipeline:** concrete upcoming milestones or issues with links.
  - **Risks, blockers, or open decisions:** name open ADRs or questions needing input, paused dependencies, or known gaps (including deferred gaps when closing a project).
- **Attach visuals when UI shipped.** When sharing is authorized, upload and embed sanitized screenshots or a short walkthrough video so readers see what landed without opening the app; note if mock data is used.
- **Keep length proportional and skip Linear's auto-diff.** Linear automatically appends status, date, lead, and milestone percentage diffs, so do not narrate percentage changes unless explaining *why* a date or status moved. For a quiet week or a single ownership/scope decision, 3 to 6 crisp lines beat padded headings.

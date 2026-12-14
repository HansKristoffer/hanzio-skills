# What informed the review workflow

Compared the published instructions on 2026-12-14. The links pin the source revisions. Install counts and the authors' claims about accuracy were excluded. The [evaluation](README.md) tests our own workflow.

## How to investigate

| Source | Decision for this skill |
| --- | --- |
| [Matt Pocock](https://github.com/mattpocock/skills/blob/dc4eb4d7e5e8c7a6720fb10d7823984ad11b49bf/skills/engineering/code-review/SKILL.md) | Derive acceptance examples independently of implementation. Give the two models different starting points, then have both check the entire change so either can catch an omission. |
| [Superpowers requesting](https://github.com/obra/superpowers/blob/522986dabe61efd8bee711a6ffe30df679cf6195/skills/requesting-code-review/SKILL.md) and [receiving](https://github.com/obra/superpowers/blob/522986dabe61efd8bee711a6ffe30df679cf6195/skills/receiving-code-review/SKILL.md) | Supply fresh contexts with a pinned range and facts. Check feedback and suggested fixes against current callers before acting. |
| [Trail of Bits differential review](https://github.com/trailofbits/skills/blob/c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5/plugins/differential-review/skills/differential-review/methodology.md) and [context building](https://github.com/trailofbits/skills/blob/c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5/plugins/audit-context-building/skills/audit-context-building/SKILL.md) | Establish the guarantees consumers rely on. Trace through actual calls, history and indirect consumers. One consequential line can warrant deep review. |
| [GStack](https://github.com/garrytan/gstack/blob/e1de0dc980027048373f6f626f459c7953613329/review/SKILL.md) and [plan completion](https://github.com/garrytan/gstack/blob/e1de0dc980027048373f6f626f459c7953613329/review/sections/plan-completion.md) | Load checks when a risk appears. Verify the effect of each requirement, including behaviour absent from the diff. Keep the existing PR and Factory records as the history. |
| [BMAD triage](https://github.com/bmad-code-org/BMAD-METHOD/blob/466d3822ba28eeff215d08a52500b2aa4df06cf3/skills/method/bmad-code-review/step-03-triage.md) and [deletion check](https://github.com/bmad-code-org/BMAD-METHOD/blob/466d3822ba28eeff215d08a52500b2aa4df06cf3/skills/method/bmad-code-review/references/deletion-check.md) | Check what removed code guaranteed. Keep separate observations until each has been tested. A prior dismissal can belong to a different trigger. |

## What to check

| Source | Decision for this skill |
| --- | --- |
| [Cursor quality](https://github.com/cursor/plugins/blob/0a7e681e52d45436846fd182ca728e7d5b5f7435/thermos/skills/thermo-nuclear-code-quality-review/SKILL.md) and [correctness](https://github.com/cursor/plugins/blob/0a7e681e52d45436846fd182ca728e7d5b5f7435/thermos/skills/thermo-nuclear-review/SKILL.md) | Try deleting a mode, duplicate rule or wrapper. Prove the simpler path preserves behaviour. The repo decides file limits. Defer thread opinions until after the first pass. |
| [Addy Osmani](https://github.com/addyosmani/agent-skills/blob/57d90c8b288b6d87787e6451f24af6e095ef4488/skills/code-review-and-quality/SKILL.md) and [Sentry](https://github.com/getsentry/skills/blob/c6bfe453920f579a497019f3b03e8adbf182c32d/skills/code-review/SKILL.md) | Keep the engineering baseline. Measure query cost against a supported workload and preserve approvals when only optional improvements remain. |
| [Anthropic PR Review Toolkit](https://github.com/anthropics/claude-plugins-official/tree/c976f697a0dd0ea98e9836908c6954f490674239/plugins/pr-review-toolkit/agents) and [Jeremy Morgan](https://github.com/jeremymorgan/code-review-skills/blob/f23b891431af2456b7a44cf5632e78046b5c9373/skills/exception-flow-analysis/SKILL.md) | Follow errors through recovery and final status. Check where a type's promise is enforced at runtime. Use focused probes inside the same review. |

## How to decide

| Source | Decision for this skill |
| --- | --- |
| [Coder Deep Review](https://github.com/coder/coder/blob/8f56660d63ae4dae2d86efeec18f14b55ac3aa00/.agents/skills/deep-review/SKILL.md) | Combine effects before deduplicating. Two small observations can imply one serious failure, or be mutually exclusive. Retest earlier findings by cause and consequence. |
| [Anthropic command](https://github.com/anthropics/claude-plugins-official/blob/c976f697a0dd0ea98e9836908c6954f490674239/plugins/code-review/commands/code-review.md) and [README](https://github.com/anthropics/claude-plugins-official/blob/c976f697a0dd0ea98e9836908c6954f490674239/plugins/code-review/README.md) | The README describes an 80-point cutoff. The command dispatches validators. Keep evidence labels and have a fresh verifier challenge potential blockers together on deep reviews. |
| [Seth Hobson](https://github.com/wshobson/agents/blob/36715e2bc3094d584612ec4cf91d290bfb526ac8/plugins/developer-essentials/skills/code-review-excellence/SKILL.md) and [multi-reviewer patterns](https://github.com/wshobson/agents/blob/36715e2bc3094d584612ec4cf91d290bfb526ac8/plugins/agent-teams/skills/multi-reviewer-patterns/SKILL.md) | Use one finding format. Decide impact from the verified outcome. Automatically taking the highest rating would amplify an overstated claim. |
| [Simota Judge](https://github.com/simota/skills/blob/80dade02b5dcdd3874cf45b5ae571a8d9b1a0730/judge/reference/tri-engine-review.md) and [CodeRabbit](https://github.com/coderabbitai/skills/blob/218590c03ecb1eee32e457870d90234656d591e4/skills/coderabbit-review/SKILL.md) | The lead validates every finding, including a lone dissent. Failed or incomplete coverage stays visible. Avoid adding another external service or voting rule. |

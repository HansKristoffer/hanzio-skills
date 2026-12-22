# hanzio-skills

Skills for Claude Code and Codex in TypeScript monorepos using Bun or Node, Prisma, Zod, oRPC, Vue, React or Expo. Each skill follows the target repository's `AGENTS.md` and `CLAUDE.md`.

Install a skill by copying or symlinking its folder from a clean checkout of `.claude/skills/` into a project's `.claude/skills/` (Claude Code) or `.agents/skills/` (Codex). For all projects use `~/.claude/skills/` or `~/.agents/skills/`, respectively. Keep the references and scripts with the skill. Exclude local secrets and installed dependencies when copying.

## Scope and plan

| Skill | Use it to |
| --- | --- |
| [scope-new-project](.claude/skills/scope-new-project/SKILL.md) | Turn client material into a priced scope, technical plan and draft reply. |
| [grill](.claude/skills/grill/SKILL.md) | Settle the decisions that need your judgment, one round at a time. |
| [plan](.claude/skills/plan/SKILL.md) | Write a buildable spec with acceptance criteria and an independent review. |
| [build-engine](.claude/skills/build-engine/SKILL.md) | Build and test typed commands, metrics, workflow actions, sync feeds and state transitions. |
| [our-libs](.claude/skills/our-libs/SKILL.md) | Find local code our packages can replace and check compatibility. |

## Build and automate

| Skill | Use it to |
| --- | --- |
| [build-tasks](.claude/skills/build-tasks/SKILL.md) | Split one plan by file ownership and integrate the work in phases. |
| [across-repos](.claude/skills/across-repos/SKILL.md) | Pilot a change in one repo, then track the remaining PRs together. |
| [factory](.claude/skills/factory/SKILL.md) | Run a build, [support ticket](.claude/skills/factory/references/resolve-issue.md) or private PR review in T3 Code. See the [daily guide](.claude/skills/factory/references/daily-use.md) for Cockpit and decisions. |
| [ninja](.claude/skills/ninja/SKILL.md) | Run a Kanpla Ninja shift, review changes, focus on one case, pause pickups or draft a handover. |
| [factory-intake](.claude/skills/factory-intake/SKILL.md) | Check capacity and duplicates before starting Factory threads. |
| [dispatched-run](.claude/skills/dispatched-run/SKILL.md) | Handle one unattended error or request and report back to its tracker. |
| [scheduled-agents](.claude/skills/scheduled-agents/SKILL.md) | Define what a run can write, replay past windows and measure useful results. |
| [handoff-thread](.claude/skills/handoff-thread/SKILL.md) | Move the current session to another machine and verify what arrived. |
| [catch-up](.claude/skills/catch-up/SKILL.md) | Drop and clean up obsolete threads, or modernize them with a short summary. |
| [takeover](.claude/skills/takeover/SKILL.md) | Finish an existing PR, branch or thread while preserving contributor credit. |

## Investigate and verify

| Skill | Use it to |
| --- | --- |
| [resolve-issue](.claude/skills/resolve-issue/SKILL.md) | Work a support case and verify recovery separately from prevention. |
| [debug](.claude/skills/debug/SKILL.md) | Reproduce the exact failure, test competing explanations and keep a regression test. |
| [agent-browser](.claude/skills/agent-browser/SKILL.md) | Test real interactions and capture comparable before and after evidence. |
| [optimize](.claude/skills/optimize/SKILL.md) | Compare one change at a time against a measured baseline. |
| [postgres-tuning](.claude/skills/postgres-tuning/SKILL.md) | Rank findings from a read-only audit and verify fixes against real traffic. |
| [prod-data](.claude/skills/prod-data/SKILL.md) | Review counts and samples, confirm the write and verify each batch. |

## Review and ship

| Skill | Use it to |
| --- | --- |
| [review](.claude/skills/review/SKILL.md) | Review local changes or PRs. Choose quick, standard or deep, or let risk decide. Verify findings and keep PR feedback in draft until asked to submit. |
| [unslop](.claude/skills/unslop/SKILL.md) | Simplify code and tests, then inspect the cleanup separately from the feature. |
| [unslop-design](.claude/skills/unslop-design/SKILL.md) | Polish a screen while preserving the product. Adapted from Damir Sokolovsky's unslop (CC BY 4.0). |
| [preflight](.claude/skills/preflight/SKILL.md) | Audit finished work, a draft PR or a stack before human review for stale gates, intermediate stack layers, untouched sibling surfaces, proof vs claims and issue closure. |
| [summarize-pr](.claude/skills/summarize-pr/SKILL.md) | Explain decisions with short diffs, a flow chart and tests. Adapted from MeLlamoPablo’s summarize-pr. |
| [land-pr](.claude/skills/land-pr/SKILL.md) | Take a PR or stack through checks, review fixes and the authorized release steps. |
| [modernize](.claude/skills/modernize/SKILL.md) | Rebase or update an aging PR and check whether it still belongs. |
| [leaving-pr-comments](.claude/skills/leaving-pr-comments/SKILL.md) | Format and check agent-authored GitHub comments posted on your behalf. |
| [docs-pr](.claude/skills/docs-pr/SKILL.md) | Check claims against the implementation and propose corrections for the docs bot. |
| [retro](.claude/skills/retro/SKILL.md) | Look for recurring mistakes across sessions. Invoke manually. |

## Communicate and demonstrate

| Skill | Use it to |
| --- | --- |
| [create-message](.claude/skills/create-message/SKILL.md) | Write a short, copyable draft with links and recommendations. |
| [customer-guide](.claude/skills/customer-guide/SKILL.md) | Trace a task through the product code and write a step-by-step guide for customers. |
| [linear](.claude/skills/linear/SKILL.md) | Use team templates and keep internal comments out of synced customer threads. |
| [product-video](.claude/skills/product-video/SKILL.md) | Direct a launch film, explainer or demo on the product's real interface, with voice, music, captions and a review page. |

# factory.config.yaml

An optional file in a repository's root that sets the factory's models, notes and rules for that project. A project needs no file: it can keep the same settings in the factory on this machine, where nothing is pushed.

## Where it is read

From the default branch on origin (`git show origin/<default>:factory.config.yaml`, after a fetch), never from a thread's worktree. A change to the file therefore takes effect once it is merged, and an issue's own branch cannot change its rules. An issue keeps the settings it started with; `factory start` run again in its thread picks up a change.

## One store per project

A project keeps its own settings in one **store**: this file (`file`), or the factory on this machine (`machine`), edited on the factory page's Settings. The page chooses the store per project, and the other one is left out whole. With no choice made, a project whose default branch has the file reads it, and any other project keeps its settings on the machine.

The settings come in layers, and a later one wins: built-in defaults, the page's settings for all projects, then the project's store. `factory settings` in a checkout prints what an issue started there would get, with its `store` and the layer each value came from (`file` for this file, `repo` for the machine).

Run `factory settings` before you write this file for a project. With `store: machine` the file is not read: the user changes the settings on the page, or moves the project to its repository there, where the page shows the machine's settings as a file to commit.

## Format

Every key is optional:

```yaml
orchestrator:
  provider: codex
  model: gpt-6.3-astra
  options: { reasoningEffort: high }
stages:
  research:
    note: Start the API with `docker compose up` before you reproduce.
  implement:
    note: |
      Run `bun test` in the package you changed before you open the PR.
      Never change files under migrations/.
  review:
    provider: codex
    model: gpt-6-astra
    options: { reasoningEffort: high }
    fallback:
      - provider: claudeAgent
        model: claude-opus-5-5
        options: { effort: high }
      - provider: antigravity
        model: gemini-4-neon
  land:
    note: |
      Merging to main deploys on Railway. Check /health and the worker's logs.
      Ship the release-please release after the merge.
setup:
  - pnpm install --frozen-lockfile
  - bunx buncargo setup --yes
previewProfile: lite
planApproval: always
reviewRounds: 3
rulings: |
  - Public API responses keep their field names; add fields, never rename them.
  - A fix that changes stored data needs a migration that can run twice.
reviewers: [anna, acme/backend]
bots: ['greptile-apps[bot]']
approval: required
merge: never
ignore: [copilot-pull-request-reviewer]
```

- Factory uses `orchestrator` for builds and for plain threads started from Cockpit or MCP. The built-in default is Codex `gpt-6.3-astra` with `reasoningEffort: high` from the first turn.
- Each delegated stage (`research`, `plan`, `implement` and `review`) uses its own target when set and otherwise inherits the orchestrator's. The review target also reviews plans.
- A target is `provider` and `model` together, as T3 Code's `orchestrator_capabilities` lists them, with optional `options` (Claude's `effort`, Codex's `reasoningEffort`). A layer that sets a target replaces the whole target below it.
- `fallback` is a target, or an ordered list of targets (a fallback chain), that a stage runs on when its own provider refuses the run (a usage limit, a sign-in, a model that is gone); step 4 of `SKILL.md` says how a thread steps through it. A layer can set it with or without the stage's own target. For review, start the chain on a provider other than the implementer's (Codex first, then Claude and Gemini), so a usage limit never stalls a review.
- The review target, its fallback chain, and the plan target when the chain covers one provider only, are also the candidates the service picks a PR's reviewers from (a second, independent reviewer on size M or L).
- `note` is added to that stage's brief under "For this project". `implement.note` is the place for the seeded account to sign in with when the implementer captures the change in the running app. `land.note` says how the project deploys, how to check it, and whether to ship its release.
- `setup`: commands a new checkout runs, in order, before its first command that needs them: the orchestrator in its worktree, each stage's child in its own (a review's is a fresh one), and the implementer in a checkout of the base for before captures. Every stage's brief carries them. Without it, a child sets a checkout up as the repository's `AGENTS.md` or README says.
- `previewProfile`: the buncargo profile `factory preview up` starts when it is given neither `--apps` nor `--profile`. Empty starts buncargo's default.
- `planApproval`: `auto` (the default), `always` or `never`: whether a plan waits for the user's approval. Step 6 of `SKILL.md` says which plans `auto` shows.
- `reviewRounds`: review rounds on a PR before the merge becomes a decision, 0 to 5, default 2; 0 skips the review.
- `rulings`: standing rules added to every brief. Remembered rulings saved from decision answers or `factory ruling add` are added beside them (with optional expiry) regardless of the project's store.
- `riskPaths`: repo-relative path globs (such as `packages/billing/**` or `src/orders/`) whose diffs always trigger a leave-open risk rule on the merge gate, alongside the built-in floor (over 400 changed lines, `.github/workflows/**`, `migrations/**`, and review `one-way` or `data` risk). Test changes against past issues with `factory replay --fail-on-leak`.

The review on GitHub (see `review-loop.md`):

- `reviewers`: logins or `org/team` to request once the PR is ready, its checks pass and the bots are done. The PR's author is left out.
- `bots`: bot logins whose review of the current head the merge waits for, such as `greptile-apps[bot]`. Default none.
- `approval`: `auto` (the default) waits for an approval when the branch rules require one, GitHub says one is required, `reviewers` is set, or the rules cannot be read and GitHub blocks the merge with green checks. `required` always waits for one; `off` never does, though requested changes and open conversations still hold the merge.
- `merge`: who merges. `auto` (the default) merges when the gate is ready; `ask` makes every merge a decision on the page; `never` leaves the merge to people, and the factory checks the deploy after. Set in a project's own store, `auto` is the maintainer's standing authorization for the factory to merge and so deploy there. Left at the default in a repository whose `AGENTS.md` asks for authorization before a merge or a deploy, an issue runs on `ask`.
- `trust`: logins outside the repository whose comments count. Members, collaborators, the owner and bots count already; anyone else is stored but hidden from the factory.
- `ignore`: logins never acted on, such as a noisy bot.
- `reviewOverdueHours`: hours a wait for a review lasts before the page marks it overdue, 1 to 720, default 24. Nobody is pinged.

The review pipeline, which reviews other people's PRs (see `review-pipeline.md`):

```yaml
reviewPipeline:
  orchestrator: { provider: codex, model: gpt-6.3-astra, options: { reasoningEffort: high } }
  note: Read the linked ticket first; the ADRs live in docs/adr.
```

- `reviewPipeline.orchestrator` selects the review thread's model independently. It has the same built-in default as `orchestrator`.
- `reviewPipeline.note`: added to the review thread's brief, like a stage's `note`. Put project-specific review checks, ADR or domain-doc paths, write-schema locations, feature-flag conventions, and read-only data inspection commands here so reviewers ground data-shape checks instead of guessing.
- `reviewPipeline.intake`: which review requests the project reads. It describes the user's own requests, so it is **machine-only**: this file and the page's settings for all projects refuse it, and the page's Settings edits it per project even when the project's store is the file, where it still applies. A project without it is never polled, though `factory new --pr <url> --review` works there. The service polls each T3 Code project that checks out a repository and sets it, every 10 minutes, and the Intake page lists the open PRs that ask the user or a listed team, whatever `auto` says.
  - `auto`: `off` (the default) only lists them; `direct` also starts a review thread by itself for each request that names the user; `all` adds requests to a listed team. Direct requests start first, then the oldest. A Skip on the Intake page holds a PR back from auto-start until it gets a newer review request.
  - `teams`: team slugs in the repository's organization, such as `[platform-team]`. `all` needs at least one.
  - `cap`: 1 to 10, default 3. Auto-start waits while the project has this many busy review issues: a round runs, or the latest round waits on the user to submit it.

A list replaces the list of the layer below it.

## Support tickets

`resolvePipeline.orchestrator` selects the model and options for [ticket resolution](resolve-issue.md). It inherits the project orchestrator when omitted. `resolvePipeline.note` gives the thread project-specific guidance, such as where to find the support guide and escalation procedure. Keep private links in machine settings. Resolution always leaves merges to a person.

```yaml
resolvePipeline:
  note: Check the support runbook and current incident policy.
```

## Workspaces and Cockpit (machine-only)

Workspaces (repositories, Linear teams, PR rules and a Standup time each) and the Cockpit's preferences are kept on this machine and edited on the page's Settings, never in this file. `following.push` among them picks the news on followed threads posted to the updates webhook ([mcp.md](mcp.md)).

Anyone who can reach the page or the MCP server can change these and every other setting: [mcp.md](mcp.md)'s **Access** says who that is.

## When it is broken

A file that does not parse, is not a mapping, or has an unknown key is left out whole, never half-applied. The issue runs on the other layers, and its thread asks a `blocked` decision quoting the error, such as `factory.config.yaml: stages.reviw: unknown key`. Fix the file on the default branch and answer the decision. An empty file, or one with only comments, counts as no file. A project whose store is the machine never reads the file, so a broken one there raises nothing.

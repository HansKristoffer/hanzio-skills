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
  provider: claudeAgent
  model: claude-fable-5-2
  options: { effort: medium }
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

- `orchestrator` is the model of the issue's own thread. `stages.research`, `plan`, `implement` and `review` each run on their own target; a stage without one runs on the orchestrator's. The review target also reviews plans.
- A target is `provider` and `model` together, as T3 Code's `orchestrator_capabilities` lists them, with optional `options` (Claude's `effort`, Codex's `reasoningEffort`). A layer that sets a target replaces the whole target below it.
- `fallback` is a target, or an ordered list of targets (a fallback chain), that a stage runs on when its own provider refuses the run (a usage limit, a sign-in, a model that is gone). Each `factory run --stage <stage> --fallback` after a failed fallback steps to the next target in the chain automatically. Without a fallback left, a usage limit with a reset time pauses the issue until the reset and then goes on by itself; any other refusal stops the issue at a `blocked` decision until the user answers. A layer can set it with or without the stage's own target. For review, configure a chain starting with a provider other than the implementer's (for example, Codex primary with Claude Opus and Gemini fallbacks) so a usage limit never stalls review.
- The review of a PR takes its **reviewers** from these settings: the review target, then its fallback chain, and the plan target when the chain covers one provider only. The review child itself runs as Reviewer 1 on the first available candidate off the implementer's provider (already blind, in its own worktree): a size S issue stops there with one model, and a size M or L issue adds one second reviewer on another provider. A model whose last non-superseded run on the issue failed waits as a spare, and a spare stands in when Reviewer 2 hits a usage limit; the review's result names it.
- `note` is added to that stage's brief under "For this project". `implement.note` is the place for the seeded account to sign in with when the implementer captures the change in the running app. `land.note` says how the project deploys, how to check it, and whether to ship its release.
- `setup`: commands a new checkout runs, in order, before its first command that needs them: the orchestrator in its worktree, each stage's child in its own (a review's is a fresh one), and the implementer in a checkout of the base for before captures. Every stage's brief carries them. Without it, a child sets a checkout up as the repository's `AGENTS.md` or README says.
- `previewProfile`: the buncargo profile `factory preview up` starts when it is given neither `--apps` nor `--profile`. Empty starts buncargo's default.
- `planApproval`: `auto` (the default) asks the user to approve the plan of a feature, a large change or a one-way door; `always` and `never` do what they say.
- `reviewRounds`: review rounds on a PR before the merge becomes a decision, 0 to 5, default 2; 0 skips the review.
- `rulings`: standing rules added to every brief.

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
  orchestrator: { provider: claudeAgent, model: claude-opus-5-5, options: { effort: high } }
  note: Read the linked ticket first; the ADRs live in docs/adr.
```

- `reviewPipeline.orchestrator`: the target a review issue's thread runs on. Default `claudeAgent` / `claude-opus-5-5` with `effort: high`.
- `reviewPipeline.note`: added to the review thread's brief, like a stage's `note`. Put project-specific review checks, ADR or domain-doc paths, write-schema locations, feature-flag conventions, and read-only data inspection commands here so reviewers ground data-shape checks instead of guessing.
- `reviewPipeline.intake`: which review requests the project reads. It describes the user's own requests, so it is **machine-only**: this file and the page's settings for all projects refuse it, and the page's Settings edits it per project even when the project's store is the file, where it still applies. A project without it is never polled, though `factory new --pr <url> --review` works there. The service polls each T3 Code project that checks out a repository and sets it, every 10 minutes, and the Intake page lists the open PRs that ask the user or a listed team, whatever `auto` says.
  - `auto`: `off` (the default) only lists them; `direct` also starts a review thread by itself for each request that names the user; `all` adds requests to a listed team. Direct requests start first, then the oldest. A Skip on the Intake page holds a PR back from auto-start until it gets a newer review request.
  - `teams`: team slugs in the repository's organization, such as `[platform-team]`. `all` needs at least one.
  - `cap`: 1 to 10, default 3. Auto-start waits while the project has this many busy review issues: a round runs, or the latest round waits on the user to submit it.

A list replaces the list of the layer below it.

## Workspaces and Cockpit (machine-only)

Named workspaces (`settings['workspaces']`) and Cockpit preferences (`settings['cockpit:config']`) live strictly in the service's local SQLite database and never in `factory.config.yaml`. Each workspace groups repository slugs (`owner/name`), Linear team keys, PR rules (`requireLinearOnPr`, `requireReviewToMerge`), and a Standup schedule (`standupTime`, IANA `standupTimezone`). GitHub review teams stay on each repository's `reviewPipeline.intake.teams`. The Cockpit preferences hold `following.push` (`off`, the default, `direct` or `all`), which picks the news on followed threads posted to the updates webhook ([mcp.md](mcp.md)).

## Who can change settings

Anyone who can reach the factory page or its MCP server (this machine, and the tailnet when the service listens there) can change the settings and rulings that go into every brief, manage machine-only workspaces and Cockpit settings, start threads, steer local T3 Code threads in tracked repositories, answer decisions, add the Intake page's sources and start their items, ask an issue's thread to start or stop its dev environment, read GitHub PR, Linear issue, and T3 Code thread excerpts surfaced on the Cockpit, create or update Linear issues via the connected API key, merge or update branches on viewer-authored PRs that satisfy GitHub branch protection and Factory's merge gate (never with `--admin`), rebase a viewer-authored PR whose base PR merged, and the viewer's PRs stacked on it, onto the default branch and force-push them (with a lease on each head), and read, edit and submit a review issue's pending GitHub reviews, approvals included, as the service's `gh` login. The Linear API key the Intake page connects is kept in the service's database on this machine and never sent back to the page. There is no sign-in: keep the tailnet to people you trust. A PR in a private repository links its issue's page, so everyone who can read that repository sees the page's address.

## When it is broken

A file that does not parse, is not a mapping, or has an unknown key is left out whole, never half-applied. The issue runs on the other layers, and its thread asks a `blocked` decision quoting the error, such as `factory.config.yaml: stages.reviw: unknown key`. Fix the file on the default branch and answer the decision. An empty file, or one with only comments, counts as no file. A project whose store is the machine never reads the file, so a broken one there raises nothing.

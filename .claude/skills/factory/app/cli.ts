#!/usr/bin/env bun
// The only thing agents run. Every command talks to the machine's factory service over loopback
// HTTP, starting it first when it is not answering, and prints JSON. Usage: `bun cli.ts help`.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'
import { APP_DIR, DEFAULT_PORT, SERVER_ENV_KEYS, appVersion, factoryHome, factoryPort, hasSystemd, sh } from './env.ts'
import { parseUrlFlags, repoWebBase, type PreviewUrl } from './evidence.ts'
import * as gh from './gh.ts'
import { prepare, pushEvidence } from './media.ts'
import { answers, buncargoDown, buncargoUp, devSelection, ownAlive, ownLog, ownStart, ownStop, reach, usesBuncargo } from './preview.ts'
import { withOverview, withSections } from './pr.ts'
import { pushTaken, takeIn, type TakenPr } from './takein.ts'
import { UNIT, install, uninstall, unitInstalled } from './service.ts'

const HELP = `factory: report to the machine's factory service. Every command prints JSON.

Issue commands (inside a T3 Code thread; the thread is the issue):
  start --title <t> [--body-file <path>] [--source <id>]
  start --pr <url> [--title <t>] [--body-file <path>] [--source <id>]
      Takes in an open PR: puts this worktree's branch on its head, with the PR's branch as its upstream.
      The title defaults to the PR's, the source to its URL, and the body is what to do with it.
  start --pr <url> --review
      Takes the PR in as above as a review issue: rounds of review, merge held at never, nothing pushed.
  status [--full]
  run --stage research|plan|implement|review|land [--on plan|pr] [--context-file <path>] [--head <sha>] [--fallback]
      Prints the run, its target, and the task to hand the child, which names the file the brief is in.
      The service adds what the stage needs from stored results; a review takes no --context-file.
      --fallback runs the stage on the next fallback target in stages.<stage>.fallback after a provider refusal.
  report [--run <id>] [--done [--result-file <path>] | --failed] <text | ->
      - reads the text from stdin. A stage's --done needs its result, checked against the brief's shape.
  finding <id> --fixed <commit> | --declined - | --filed <url>
  update [--kind bug|feature] [--title <t>] [--pr <url>] [--merge ask|never]
  ask --kind plan|question|blocked|merge --question <q> --recommend <text>
      [--provisional] [--body-file <path>] [--option <label>]... [--replaces <id>]... [--head <sha>] [--round]
      A merge decision needs --head and has the options Merge and Do not merge. --round asks about
      going on past the review round budget. --replaces supersedes an open question. For --kind plan,
      --body-file may be omitted to attach the latest stored plan automatically.
  answer <decision> <text | ->
  close --outcome shipped|reviewed|not-a-bug|duplicate|already-fixed|dropped [--deploy verified|unverified|none]
        [--report-file <path>] <summary | ->
  review saved [--pr <url|#n>] --head <sha> --recommend approve|request-changes|comment --blocking <n> --comments <n>
               (--review-id <n> --review-url <url> | --chat) [--notes-file <path>]
      Records the round a review issue saved as a pending review (or gave in the thread with --chat), as this
      thread's gh login. --review-id on a chat round turns that round pending. Optional --notes-file stores
      private Needs your eyes notes shown in the factory review drawer (never posted to GitHub).
      Prints { round, since } (plus pr on a stack): since is the previous round's head.
  review submit approve|request-changes|comment [--pr <url|#n> | --all]
      Only on the user's word in this thread: submits the latest round's pending review as this gh login.
      Refused unless that round is pending and this login saved it.
  review discard [--pr <url|#n>]
      Only on the user's word in this thread: deletes the latest round's pending review, under the same rule,
      so the next round runs now.
  review status                  every round with its state, and what the issue waits for

The review on GitHub (gh runs here, as this thread's login):
  pr sync                        read the PR, store it, print what needs action and the gate
  pr ready                       publish captures, mark the PR ready, and write the reviewer notes
  pr ready --request             request settings.reviewers once checks pass and bots are done
  pr push                        push HEAD to the branch of a PR the issue took in (start --pr)
  pr review                      post the last internal review's findings on the PR as one review comment
  pr reply <item> --fixed <commit> [-] | --declined - | --answered -
  pr ignore <item> [<reason | ->]
  pr round -                     post the round's summary, ask again each reviewer who has not approved, close the round
  gate                           sync, then print the merge gate
  risk --head <sha> --none | --rule <text>
  wait --on checks|bots|review|merge|deploy [--until <ISO time>] [--note <text>] | wait --clear
      --until: the service wakes this thread then to check again, unless it has reported since.
  wait --on limit --until <ISO time> [--note <text>]
      A stage stopped by its provider's usage limit: the service wakes this thread once the limit resets.
  note                           print the note on this issue's piece of work, which the user reads in the Cockpit
  note <text | -> | note --clear
      Replace the note (at most 280 characters, shown in full on the Cockpit and Standup rows), or remove it.
      Prints the note it replaced.

What the reviewer looks at (git, ffmpeg and buncargo run here, in this checkout):
  overview brief
      The target and the task for the child that writes the PR's overview page with the summarize-pr
      skill, and the page's path. The brief goes to a file the task names.
  overview put [<file>]
      Store the page the child wrote (by default the path overview brief printed), serve it from the
      issue's page, and link it at the top of the PR's body in a private repository.
  evidence add <file> --title <t> [--label before|after] [--commit <sha>] [--run <id>] [<note> | -]
      A screenshot (png, jpg, webp, gif) or a video (mp4, webm, mov) of the change, shown on the issue's
      page. Two captures under one title, labelled before and after, show side by side. The same title
      and label again replaces the capture. --commit names the commit a capture shows when that is not
      this checkout's HEAD, such as a before taken in a checkout of the base.
  evidence list [--run <id>] | evidence remove <id> [--run <id>]
  evidence publish [--to <issue or PR url>]
      Push the captures to a ref on GitHub and show them in the PR's body; --to also posts them as one
      comment there. pr ready publishes too.
  preview up [--apps <a,b> | --profile <name>]
      With a dev.config.ts: start this checkout's buncargo run, detached, and put its URLs on the page.
      Neither flag starts the settings' previewProfile, or buncargo's default without one.
  preview up --url <name>=<url>... [--timeout <seconds>] -- <command>
      Without one: run the project's start command outside this session, with this environment, wait
      until every URL answers (180 seconds), and put them on the page. Without a command, the URLs of an
      app you started are registered.
  Either way a localhost URL goes on the page under the host the page is read at when it answers there;
  one that answers on this machine only stays, with a warning that gives the ssh -L line to reach it.
  preview down                   stop what preview up started
  preview failed <reason | ->    say on the page why it did not start

Anywhere:
  settings                       the settings an issue started here would get
  new --title <t> | --pr <url> [--body-file <path>] [--source <id>] [--merge ask|never] [--again]
  new --pr <url> --review [--stack] [--source <id>]
      Starts a thread that reviews someone else's open, ready PR in rounds, on reviewPipeline.orchestrator.
      With --stack, resolves the full stack chained from that PR and tracks all ready PRs in one thread.
  drop <issue> [<reason | ->]   close an open issue as dropped, from outside its thread
  board
  cockpit [--scope <raw>] [--refresh] [--cached]
  follow <url>                   follow a GitHub pull request or issue, or a Linear issue, in the Cockpit's Following
  unfollow <url | alias>         stop following it; commenting on it again does not follow it again
  following [--json] [--cached]  the threads the Cockpit follows, those with news first; --cached skips the first sync
  history [--days <n>]
  mcp                            the MCP server's addresses, on this machine and the tailnet, and the
                                 commands that add it to Claude Code and Codex, with the webhook's state
  serve                          run the server in the foreground
  service install|uninstall      keep the server up across reboots`

const ISSUE_COMMANDS = new Set([
	'start',
	'status',
	'run',
	'report',
	'update',
	'ask',
	'answer',
	'close',
	'finding',
	'pr',
	'gate',
	'risk',
	'wait',
	'note',
	'evidence',
	'preview',
	'overview',
	'review'
])

class UsageError extends Error {}

let port = DEFAULT_PORT
let base = `http://127.0.0.1:${DEFAULT_PORT}`
const threadId = process.env.T3CODE_THREAD_ID

function parseStrictNum(value: string | undefined): number {
	if (value === undefined || value.trim() === '') return Number.NaN
	return Number(value)
}

async function call(method: string, path: string, body?: unknown) {
	const res = await fetch(base + path, {
		method,
		headers: { 'content-type': 'application/json', ...(threadId && { 'x-factory-thread': threadId }) },
		...(body !== undefined && { body: JSON.stringify(body) })
	})
	const json = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as Record<string, unknown>
	if (!res.ok) throw new Error(String(json.error ?? `HTTP ${res.status}`))
	return json
}

async function health() {
	try {
		const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) })
		return res.ok ? ((await res.json()) as { version: string; appDir?: string }) : null
	} catch {
		return null
	}
}

async function waitFor(check: () => Promise<boolean>, ms: number) {
	const until = Date.now() + ms
	while (Date.now() < until) {
		if (await check()) return true
		await Bun.sleep(100)
	}
	return false
}

const usesUnit = () => process.platform === 'linux' && port === DEFAULT_PORT && !process.env.FACTORY_HOME && unitInstalled()
const usesLaunchd = () => process.platform === 'darwin' && port === DEFAULT_PORT && !process.env.FACTORY_HOME && unitInstalled()
const transientUnit = () => `factory-${port}`

function serverEnv() {
	const env: Record<string, string> = { FACTORY_HOME: factoryHome(), FACTORY_PORT: String(port) }
	for (const key of SERVER_ENV_KEYS) {
		if (key === 'FACTORY_HOME' || key === 'FACTORY_PORT') continue
		const value = process.env[key]
		if (value) env[key] = value
	}
	return env
}

const serveCommand = () => [process.execPath, join(APP_DIR, 'cli.ts'), 'serve']

const logPath = () => join(factoryHome(), 'server.log')

/** A process spawned from a thread dies with the thread's systemd scope, so on Linux the server is a unit of its own. */
function startUnit() {
	const log = logPath()
	if (usesUnit()) {
		sh(['systemctl', '--user', 'start', UNIT])
		return UNIT
	}
	if (hasSystemd()) {
		sh(['systemctl', '--user', 'reset-failed', transientUnit()])
		const setenv = Object.entries(serverEnv()).map(([key, value]) => `--setenv=${key}=${value}`)
		const started = sh(
			[
				'systemd-run',
				'--user',
				'--quiet',
				'--collect',
				`--unit=${transientUnit()}`,
				`--property=StandardOutput=append:${log}`,
				`--property=StandardError=append:${log}`,
				...setenv,
				...serveCommand()
			]
		)
		if (!started.ok) {
			// Another concurrent CLI may have just started the same transient unit.
			if (sh(['systemctl', '--user', 'is-active', '--quiet', transientUnit()]).ok) return transientUnit()
			throw new Error(`systemd-run failed: ${started.err}`)
		}
		return transientUnit()
	}
	return null
}

function spawnDetached() {
	const out = openSync(logPath(), 'a')
	try {
		const child = Bun.spawn(serveCommand(), {
			env: { ...process.env, ...serverEnv() },
			stdio: ['ignore', out, out],
			detached: true
		})
		child.unref()
	} finally {
		closeSync(out)
	}
}

/** Starts the server when it is not answering, and replaces one that runs other code. */
async function ensureServer() {
	const version = appVersion()
	const running = await health()
	if (running?.version === version) return
	if (running?.appDir && running.appDir !== APP_DIR) {
		// Another checkout of the skill (a development copy, a thread's worktree of hanzio-skills) never
		// replaces the machine's server: it uses it, and says so.
		console.error(
			`factory: the server on port ${port} runs version ${running.version} from ${running.appDir}; this CLI is version ${version} from ${APP_DIR}. Using the running server.`
		)
		return
	}
	if (running) {
		await call('POST', '/api/shutdown', {}).catch(() => {})
		await waitFor(async () => (await health())?.version !== running.version, 7000)
		if (usesUnit() || usesLaunchd()) {
			// Restart=always (systemd) or KeepAlive=true (launchd) brings it back on the code now on disk.
			if (await waitFor(async () => (await health())?.version === version, 15_000)) return
			throw new Error(
				usesUnit()
					? `the factory unit restarted on another version; run: systemctl --user restart ${UNIT}`
					: 'the factory launchd agent restarted on another version; run: factory service install'
			)
		}
		if (hasSystemd()) {
			// Give systemd time to collect the exiting transient unit before starting a replacement with the same name.
			await waitFor(async () => !sh(['systemctl', '--user', 'is-active', '--quiet', transientUnit()]).ok, 3000)
		}
	}
	if (!(await health())) {
		// systemd opens the log before the server runs, so its folder must exist on the first start.
		mkdirSync(factoryHome(), { recursive: true })
		const unit = startUnit()
		const up = async () => (await health())?.version === version
		if (unit && !(await waitFor(up, 5000))) {
			// A user manager that cannot run the unit (some containers and CI runners): run it as a plain
			// background process, which lasts until this thread's session ends, and say why.
			const status = sh(['systemctl', '--user', 'status', unit, '--no-pager', '-n', '5'])
			console.error(
				`factory: systemd could not start ${unit}, so the server runs as a background process of this session.\n${status.out}\n${logTail()}`
			)
			spawnDetached()
		} else if (!unit) spawnDetached()
	}
	const ok = await waitFor(async () => (await health())?.version === version, 8000)
	if (!ok) {
		const now = await health()
		throw new Error(
			now
				? `the server on port ${port} runs version ${now.version}, not ${version}`
				: `the factory server did not start.\n${logTail()}`
		)
	}
}

function logTail() {
	if (!existsSync(logPath())) return `${logPath()} does not exist`
	const lines = readFileSync(logPath(), 'utf8').trimEnd().split('\n').slice(-10)
	return `Last lines of ${logPath()}:\n${lines.join('\n')}`
}

function readFile(path: string | undefined, flag: string) {
	if (!path) return undefined
	if (!existsSync(path)) throw new UsageError(`${flag}: ${path} does not exist`)
	return readFileSync(path, 'utf8')
}

function args<const T extends ParseArgsOptionsConfig>(argv: string[], options: T) {
	try {
		return parseArgs({ args: argv, options, allowPositionals: true, strict: true })
	} catch (error) {
		throw new UsageError((error as Error).message)
	}
}

const str = (value: unknown) => (typeof value === 'string' ? value : undefined)

/** The text an agent passes: `-` reads it from stdin, so backticks and `$(...)` reach the service unchanged
 * instead of being run by the shell. People can still type it as words. */
async function textOf(positionals: string[]) {
	if (positionals.length === 1 && positionals[0] === '-') return (await Bun.stdin.text()).trimEnd()
	return positionals.join(' ')
}

async function main(argv: string[]) {
	const [command, ...rest] = argv
	if (!command || command === 'help' || command === '--help') {
		console.log(HELP)
		return
	}
	port = factoryPort()
	base = `http://127.0.0.1:${port}`
	if (command === 'serve') {
		const { detectTailnet, startServer } = await import('./server.ts')
		const server = startServer({
			home: factoryHome(),
			port,
			tailnet: await detectTailnet(),
			retryTailnet: true,
			onShutdown: () => process.exit(0)
		})
		const stop = () => {
			server.stop()
			process.exit(0)
		}
		process.on('SIGTERM', stop)
		process.on('SIGINT', stop)
		console.log(`factory ${server.version} listening on 127.0.0.1:${port}`)
		return
	}
	if (command === 'service') {
		const action = rest[0]
		if (action === 'install') {
			const log = join(factoryHome(), 'server.log')
			mkdirSync(factoryHome(), { recursive: true })
			const result = install(serveCommand(), serverEnv(), log, transientUnit())
			await waitFor(async () => !!(await health()), 8000)
			print({ ...result, health: await health() })
			return
		}
		if (action === 'uninstall') return print(uninstall())
		throw new UsageError('service: install or uninstall')
	}

	if (ISSUE_COMMANDS.has(command) && !threadId) {
		throw new UsageError('run this inside a T3 Code thread: T3CODE_THREAD_ID is not set')
	}
	if (command === 'report') {
		const { values, positionals } = args(rest, {
			run: { type: 'string' },
			done: { type: 'boolean' },
			failed: { type: 'boolean' },
			'result-file': { type: 'string' }
		})
		const message = await textOf(positionals)
		if (!message) throw new UsageError('report: give the text to report, or - to read it from stdin')
		if (values.done && values.failed) throw new UsageError('report: give --done or --failed, not both')
		if ((values.done || values.failed) && !values.run) throw new UsageError('--done and --failed need --run')
		if (values['result-file'] && !values.done) throw new UsageError('--result-file goes with --done')
		const raw = readFile(str(values['result-file']), '--result-file')
		let result: unknown
		if (raw !== undefined) {
			try {
				result = JSON.parse(raw)
			} catch (error) {
				throw new UsageError(`--result-file: ${values['result-file']} is not JSON: ${(error as Error).message}`)
			}
		}
		await ensureServer()
		const body = { text: message, done: values.done, failed: values.failed, result }
		return print(
			values.run
				? await call('POST', `/api/runs/${encodeURIComponent(str(values.run)!)}/report`, body)
				: await call('POST', '/api/issue/report', body)
		)
	}

	switch (command) {
		case 'start': {
			const { values } = args(rest, {
				title: { type: 'string' },
				'body-file': { type: 'string' },
				source: { type: 'string' },
				pr: { type: 'string' },
				review: { type: 'boolean' }
			})
			if (values.review && !values.pr) throw new UsageError('start --review: give the PR to review with --pr <url>')
			const body = readFile(str(values['body-file']), '--body-file')
			let taken: TakenPr | undefined
			if (values.pr) {
				try {
					taken = await takeIn(values.pr, process.cwd())
				} catch (error) {
					throw new UsageError(`start --pr: ${(error as Error).message}`)
				}
			}
			await ensureServer()
			return print(
				await call('POST', '/api/issue/start', {
					cwd: process.cwd(),
					title: values.title,
					body,
					source: values.source,
					taken,
					review: values.review
				})
			)
		}
		case 'status': {
			const { values } = args(rest, { full: { type: 'boolean' } })
			await ensureServer()
			return print(await call('POST', '/api/issue/status', { full: values.full }))
		}
		case 'settings':
			await ensureServer()
			return print(await call('POST', '/api/settings/resolve', { cwd: process.cwd() }))
		case 'run': {
			const { values } = args(rest, {
				stage: { type: 'string' },
				on: { type: 'string' },
				'context-file': { type: 'string' },
				head: { type: 'string' },
				fallback: { type: 'boolean' }
			})
			if (!values.stage) throw new UsageError('run: --stage is required')
			const context = readFile(str(values['context-file']), '--context-file')
			// A review of the PR reviews the commit this worktree is on, unless told another.
			const reviewed = values.head ?? (values.stage === 'review' && values.on !== 'plan' ? head() : undefined)
			await ensureServer()
			return print(withBriefFile(await call('POST', '/api/issue/run', { stage: values.stage, on: values.on, context, head: reviewed, fallback: values.fallback })))
		}
		case 'update': {
			const { values } = args(rest, { kind: { type: 'string' }, title: { type: 'string' }, pr: { type: 'string' }, merge: { type: 'string' } })
			await ensureServer()
			return print(await call('POST', '/api/issue/update', values))
		}
		case 'ask': {
			const { values } = args(rest, {
				kind: { type: 'string' },
				question: { type: 'string' },
				recommend: { type: 'string' },
				provisional: { type: 'boolean' },
				'body-file': { type: 'string' },
				option: { type: 'string', multiple: true },
				replaces: { type: 'string', multiple: true },
				head: { type: 'string' },
				round: { type: 'boolean' }
			})
			const body = readFile(str(values['body-file']), '--body-file')
			await ensureServer()
			return print(
				await call('POST', '/api/issue/ask', {
					kind: values.kind,
					question: values.question,
					recommend: values.recommend,
					provisional: values.provisional,
					body,
					options: values.option ?? [],
					replaces: values.replaces ?? [],
					head: values.head,
					round: values.round
				})
			)
		}
		case 'answer': {
			const { positionals } = args(rest, {})
			const [decision, ...words] = positionals
			const answer = await textOf(words)
			if (!decision || !answer) throw new UsageError('answer: give the decision id and the answer')
			await ensureServer()
			return print(await call('POST', '/api/issue/answer', { decision, text: answer }))
		}
		case 'close': {
			const { values, positionals } = args(rest, {
				outcome: { type: 'string' },
				deploy: { type: 'string' },
				'report-file': { type: 'string' }
			})
			const report = readFile(str(values['report-file']), '--report-file')
			await ensureServer()
			return print(
				await call('POST', '/api/issue/close', {
					outcome: values.outcome,
					deploy: values.deploy,
					report,
					summary: await textOf(positionals)
				})
			)
		}
		case 'new': {
			const { values } = args(rest, {
				title: { type: 'string' },
				'body-file': { type: 'string' },
				source: { type: 'string' },
				merge: { type: 'string' },
				again: { type: 'boolean' },
				pr: { type: 'string' },
				review: { type: 'boolean' },
				stack: { type: 'boolean' }
			})
			if (values.review && !values.pr) throw new UsageError('new --review: give the PR to review with --pr <url>')
			if (values.stack && !values.review) throw new UsageError('new --stack: --stack goes with --review --pr <url>')
			const body = readFile(str(values['body-file']), '--body-file')
			await ensureServer()
			return print(
				await call('POST', '/api/threads', {
					cwd: process.cwd(),
					title: values.title,
					body,
					source: values.source,
					merge: values.merge,
					again: values.again,
					pr: values.pr,
					review: values.review,
					stack: values.stack
				})
			)
		}
		case 'review':
			await ensureServer()
			return print(await reviewCommand(rest))
		case 'pr':
			await ensureServer()
			return print(await prCommand(rest))
		case 'evidence':
			await ensureServer()
			return print(await evidenceCommand(rest))
		case 'overview':
			await ensureServer()
			return print(await overviewCommand(rest))
		case 'preview':
			await ensureServer()
			return print(await previewCommand(rest))
		case 'gate': {
			await ensureServer()
			return print((await sync()).gate)
		}
		case 'risk': {
			const { values } = args(rest, { head: { type: 'string' }, none: { type: 'boolean' }, rule: { type: 'string' } })
			await ensureServer()
			return print(await call('POST', '/api/issue/risk', values))
		}
		case 'wait': {
			const { values } = args(rest, { on: { type: 'string' }, note: { type: 'string' }, until: { type: 'string' }, clear: { type: 'boolean' } })
			await ensureServer()
			return print(await call('POST', '/api/issue/wait', values))
		}
		case 'note': {
			const { values, positionals } = args(rest, { clear: { type: 'boolean' } })
			const text = await textOf(positionals)
			if (values.clear && positionals.length) throw new UsageError('note: give the text or --clear, not both')
			if (!values.clear && positionals.length && !text.trim()) throw new UsageError('note: give non-empty text, or use --clear to remove the note')
			await ensureServer()
			return print(await call('POST', '/api/issue/note', values.clear ? { text: '' } : positionals.length ? { text } : {}))
		}
		case 'finding': {
			const { values, positionals } = args(rest, { fixed: { type: 'string' }, declined: { type: 'boolean' }, filed: { type: 'string' } })
			const [id, ...words] = positionals
			const modes = [values.fixed !== undefined, !!values.declined, values.filed !== undefined].filter(Boolean).length
			if (modes > 1) throw new UsageError('finding: give only one of --fixed, --declined or --filed')
			const outcome = values.fixed ? 'fixed' : values.declined ? 'declined' : values.filed ? 'filed' : undefined
			if (!id || !outcome) throw new UsageError('finding: give the id and one of --fixed <commit>, --declined - (reason on stdin), --filed <url>')
			const note = values.fixed ?? values.filed ?? (await textOf(words))
			await ensureServer()
			return print(await call('POST', '/api/issue/finding', { id, outcome, note }))
		}
		case 'drop': {
			const { positionals } = args(rest, {})
			const [issue, ...words] = positionals
			if (!issue) throw new UsageError('drop: give the issue id, as factory board lists it')
			const reason = await textOf(words)
			await ensureServer()
			return print(await call('POST', `/api/issues/${encodeURIComponent(issue)}/drop`, { reason: reason || undefined }))
		}
		case 'cockpit': {
			const { values } = args(rest, { scope: { type: 'string' }, refresh: { type: 'boolean' }, cached: { type: 'boolean' } })
			await ensureServer()
			const qs = values.scope ? `?scope=${encodeURIComponent(values.scope)}` : ''
			if (values.refresh) await call('POST', '/api/cockpit/refresh', { force: true })
			let data = await call('GET', `/api/cockpit${qs}`)
			if (data.cold === true && !values.cached && !values.refresh) {
				await call('POST', '/api/cockpit/refresh', { force: true })
				data = await call('GET', `/api/cockpit${qs}`)
			}
			return print(data)
		}
		case 'follow': {
			const { positionals } = args(rest, {})
			if (positionals.length !== 1) throw new UsageError('follow: give the link of one GitHub pull request or issue, or one Linear issue')
			await ensureServer()
			const res = await call('POST', '/api/cockpit/follow', { url: positionals[0] })
			if (res.ok === false) throw new Error(String(res.error ?? 'could not follow it'))
			return print(res)
		}
		case 'unfollow': {
			const { positionals } = args(rest, {})
			if (positionals.length !== 1) throw new UsageError('unfollow: give the link or the alias of one followed thread, as factory following lists it')
			const given = positionals[0]!
			await ensureServer()
			return print(await call('POST', '/api/cockpit/unfollow', /^https?:\/\//i.test(given) ? { url: given } : { alias: given }))
		}
		case 'following': {
			const { values } = args(rest, { json: { type: 'boolean' }, cached: { type: 'boolean' } })
			await ensureServer()
			let data = await call('GET', '/api/cockpit')
			if (data.cold === true && !values.cached) {
				await call('POST', '/api/cockpit/refresh', { force: true })
				data = await call('GET', '/api/cockpit')
			}
			const following = (data.following ?? []) as { alias: string; title: string; url: string; state: string; headline: string; unseenCount: number }[]
			if (values.json) return print(following)
			if (!following.length) return console.log('Following nothing yet. factory follow <url> adds a thread.')
			for (const f of following) {
				console.log(`${f.unseenCount > 0 ? '•' : ' '} ${f.alias}  ${f.state}  ${f.headline}\n  ${f.title}\n  ${f.url}`)
			}
			return
		}
		case 'board': {
			await ensureServer()
			const board = await call('GET', '/api/board')
			const issues = (board.issues as Record<string, unknown>[]).map(({ id, title, repo, stage, pipeline, source, needsYou, threadLink }) => ({
				id,
				title,
				repo,
				stage,
				...(pipeline === 'review' && { pipeline }),
				source,
				needsYou,
				threadLink
			}))
			return print({ open: board.open, needsYou: board.needsYou, limited: board.limited, failing: board.failing, issues })
		}
		case 'mcp': {
			await ensureServer()
			return print(await call('GET', '/api/mcp'))
		}
		case 'history': {
			const { values } = args(rest, { days: { type: 'string' } })
			await ensureServer()
			return print(await call('GET', `/api/history?days=${encodeURIComponent(str(values.days) ?? '7')}`))
		}
		default:
			throw new UsageError(`unknown command ${command}; run: bun ${join(APP_DIR, 'cli.ts')} help`)
	}
}

const SUBMITTED_AS = { APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED', COMMENT: 'COMMENTED' } as const

/** The service checks the values: a missing or malformed number reaches it as null and is refused there. Submit and
 * discard run gh as this thread's login, which owns the pending review, after the service agrees the latest round
 * is that login's pending review. */
async function reviewCommand(argv: string[]) {
	const [sub, ...rest] = argv
	if (sub === 'status') {
		args(rest, {})
		return call('POST', '/api/issue/review/status', {})
	}
	if (sub === 'submit') {
		const parsed = args(rest, { pr: { type: 'string' }, all: { type: 'boolean' } })
		const [event, ...extra] = parsed.positionals
		if (!event || extra.length) throw new UsageError('review submit: give one of approve, request-changes, comment')
		const planned = (await call('POST', '/api/issue/review/submit', {
			event,
			login: await gh.login(),
			pr: parsed.values.pr,
			all: parsed.values.all
		})) as
			| { url: string; reviewId: number; event: keyof typeof SUBMITTED_AS }
			| { items: { url: string; reviewId: number; event: keyof typeof SUBMITTED_AS }[] }
		if ('items' in planned) {
			const submitted = []
			for (const round of planned.items) {
				const done = await gh.submitPendingReview(round.url, round.reviewId, round.event)
				const written = await call('POST', '/api/issue/review/written', {
					reviewId: round.reviewId,
					submittedAs: SUBMITTED_AS[round.event],
					submittedAt: done.submittedAt
				})
				submitted.push({ ...written, pr: round.url, url: done.url })
			}
			return { submitted }
		}
		const done = await gh.submitPendingReview(planned.url, planned.reviewId, planned.event)
		const written = await call('POST', '/api/issue/review/written', {
			reviewId: planned.reviewId,
			submittedAs: SUBMITTED_AS[planned.event],
			submittedAt: done.submittedAt
		})
		return { ...written, url: done.url }
	}
	if (sub === 'discard') {
		const parsed = args(rest, { pr: { type: 'string' } })
		if (parsed.positionals.length) throw new UsageError(`review discard: unexpected argument ${parsed.positionals[0]}`)
		const round = (await call('POST', '/api/issue/review/discard', { login: await gh.login(), pr: parsed.values.pr })) as { url: string; reviewId: number }
		await gh.deletePendingReview(round.url, round.reviewId)
		return call('POST', '/api/issue/review/discarded', { reviewId: round.reviewId })
	}
	if (sub !== 'saved') throw new UsageError('review: saved, submit, discard or status')
	const { values } = args(rest, {
		pr: { type: 'string' },
		head: { type: 'string' },
		recommend: { type: 'string' },
		blocking: { type: 'string' },
		comments: { type: 'string' },
		'review-id': { type: 'string' },
		'review-url': { type: 'string' },
		'notes-file': { type: 'string' },
		chat: { type: 'boolean' }
	})
	const id = values['review-id']
	return call('POST', '/api/issue/review/saved', {
		pr: values.pr,
		head: values.head,
		recommend: values.recommend,
		blocking: parseStrictNum(values.blocking),
		comments: parseStrictNum(values.comments),
		// The login that saved the review, which the service checks before it treats a missing review as discarded.
		login: await gh.login(),
		reviewId: id === undefined ? undefined : parseStrictNum(id),
		reviewUrl: values['review-url'],
		reviewerNotes: readFile(values['notes-file'], '--notes-file'),
		chat: values.chat
	})
}

/** Reads the PR as this thread's login and hands it to the service, which answers with the sync result. */
async function sync() {
	return call('POST', '/api/issue/pr/snapshot', { raw: await gh.readPr(await prUrl()) })
}

const prUrlOrNone = async () => ((await call('POST', '/api/issue/status', {})).issue as { prUrl?: string }).prUrl

async function prUrl() {
	const url = await prUrlOrNone()
	if (!url) throw new UsageError('this issue has no PR yet: run factory update --pr <url>')
	return url
}

/** Brings the reviewer notes in the PR's body up to date. The service links the factory page and the overview
 * from them only when told the repository is private. */
async function writeNotes(url: string) {
	const [repoPrivate, existingBody] = await Promise.all([gh.isPrivate(gh.parsePrUrl(url)), gh.prBody(url)])
	const plan = await call('POST', '/api/issue/pr/plan', { action: 'notes', repoPrivate })
	const overview = typeof plan.overview === 'string' ? plan.overview : null
	await gh.setBody(url, withOverview(withSections(existingBody, String(plan.sections)), overview))
}

async function prCommand(argv: string[]) {
	const [action, ...rest] = argv
	if (action === 'sync') return sync()
	if (action === 'push') {
		let pushed: ReturnType<typeof pushTaken>
		try {
			pushed = pushTaken(process.cwd())
		} catch (error) {
			throw new UsageError(`pr push: ${(error as Error).message}`)
		}
		// A stage's child pushes from its own thread, which is no issue: the push stands, the line is skipped.
		await call('POST', '/api/issue/report', { text: `Pushed ${pushed.pushed.slice(0, 7)} to ${pushed.to}` }).catch(() => {})
		return pushed
	}
	if (action === 'review') {
		const plan = await call('POST', '/api/issue/pr/plan', { action: 'review', login: await gh.login() })
		await gh.review(String(plan.url), String(plan.body))
		return call('POST', '/api/issue/pr/written', { action: 'reviewed', findings: plan.findings })
	}
	if (action === 'ready') {
		const { values } = args(rest, { request: { type: 'boolean' } })
		if (values.request) {
			await sync()
			const plan = await call('POST', '/api/issue/pr/plan', { action: 'request' })
			const reviewers = plan.reviewers as string[]
			if (reviewers.length) await gh.addReviewers(String(plan.url), reviewers)
			return call('POST', '/api/issue/pr/written', { action: 'requested', reviewers })
		}
		// The captures go up first, so the body that goes ready already shows them.
		const evidence = await publishEvidence()
		const url = await prUrl()
		await gh.markReady(url)
		await writeNotes(url)
		await call('POST', '/api/issue/pr/written', { action: 'ready' })
		return { ...(await sync()), evidence }
	}
	if (action === 'reply') {
		const { values, positionals } = args(rest, { fixed: { type: 'string' }, declined: { type: 'boolean' }, answered: { type: 'boolean' } })
		const [item, ...words] = positionals
		const modes = [values.fixed !== undefined, !!values.declined, !!values.answered].filter(Boolean).length
		if (modes > 1) throw new UsageError('pr reply: give only one of --fixed, --declined or --answered')
		const outcome = values.fixed ? 'fixed' : values.declined ? 'declined' : values.answered ? 'answered' : undefined
		if (!item || !outcome) throw new UsageError('pr reply: give the item and one of --fixed <commit>, --declined -, --answered -')
		const text = words.length ? await textOf(words) : undefined
		if (outcome !== 'fixed' && !text) throw new UsageError(`pr reply --${outcome}: give the reply on stdin with -`)
		const plan = await call('POST', '/api/issue/pr/plan', { action: 'reply', item, outcome, commit: values.fixed, text, login: await gh.login() })
		const url = String(plan.url)
		if (plan.commit && !(await gh.contains(gh.parsePrUrl(url), String(plan.head), String(plan.commit)))) {
			throw new UsageError(`pr reply --fixed: ${plan.commit} is not in the PR's head ${String(plan.head).slice(0, 7)}; push it first`)
		}
		const ids: string[] = []
		if (plan.thread) ids.push(await gh.replyInThread(String(plan.thread), String(plan.body)))
		else await gh.comment(url, String(plan.body))
		if (plan.resolve) await gh.resolveThread(String(plan.thread))
		return call('POST', '/api/issue/pr/written', {
			action: 'reply',
			item,
			outcome,
			commit: plan.commit ?? undefined,
			note: text?.slice(0, 2000),
			resolved: plan.resolve,
			ids
		})
	}
	if (action === 'ignore') {
		const { positionals } = args(rest, {})
		const [item, ...words] = positionals
		if (!item) throw new UsageError('pr ignore: give the item id')
		return call('POST', '/api/issue/pr/written', { action: 'ignore', item, note: (await textOf(words)) || undefined })
	}
	if (action === 'round') {
		const { positionals } = args(rest, {})
		const text = await textOf(positionals)
		if (!text) throw new UsageError("pr round: give the round's summary on stdin with -")
		const plan = await call('POST', '/api/issue/pr/plan', { action: 'round', text, login: await gh.login() })
		const url = String(plan.url)
		await gh.comment(url, String(plan.body))
		const again = plan.rerequest as string[]
		const ref = gh.parsePrUrl(url)
		await Promise.all(again.map((reviewer) => gh.requestAgain(ref, reviewer)))
		return call('POST', '/api/issue/pr/written', { action: 'round', reviewers: again })
	}
	throw new UsageError('pr: sync, ready, push, review, reply, ignore or round')
}

const head = () => sh(['git', 'rev-parse', 'HEAD']).out || undefined
const checkoutTop = () => sh(['git', 'rev-parse', '--show-toplevel']).out || process.cwd()

/** Pushes the captures GitHub does not have yet. A push that fails is reported, never thrown: the captures
 * stay on the page, and the PR's body says so. */
async function publishEvidence() {
	const plan = await call('POST', '/api/issue/evidence', { action: 'plan' })
	const files = plan.files as { name: string; path: string }[]
	if (!plan.unpublished || !files.length) return { pushed: 0 }
	try {
		const { commit } = pushEvidence(process.cwd(), String(plan.ref), files, String(plan.message))
		const base = repoWebBase(sh(['git', 'remote', 'get-url', 'origin']).out)
		await call('POST', '/api/issue/evidence', { action: 'published', commit, files: files.map((f) => f.name), base: base ?? undefined })
		return { pushed: Number(plan.unpublished), commit, ref: plan.ref }
	} catch (error) {
		const message = (error as Error).message
		await call('POST', '/api/issue/report', { text: `Captures could not be pushed to GitHub, so they show on the page only: ${message}`.slice(0, 1900) })
		return { pushed: 0, error: message }
	}
}

async function overviewCommand(argv: string[]) {
	const [action, ...rest] = argv
	if (action === 'brief') {
		const { brief, ...started } = await call('POST', '/api/issue/overview', { action: 'brief' })
		mkdirSync(String(started.folder), { recursive: true })
		const briefFile = join(String(started.folder), 'brief.md')
		writeFileSync(briefFile, `${brief}\n`)
		return {
			...started,
			briefFile,
			task: `You write the overview page of a factory issue's PR. Your task is the brief in \`${briefFile}\`: read the whole file before anything else, then do what it says.`
		}
	}
	if (action === 'put') {
		const { positionals } = args(rest, {})
		const stored = await call('POST', '/api/issue/overview', { action: 'put', path: positionals[0] ? resolve(positionals[0]) : undefined })
		const pr = await prUrlOrNone()
		if (pr) await writeNotes(pr)
		return { ...stored, prBody: pr ? 'updated' : 'no PR yet' }
	}
	throw new UsageError('overview: brief or put [<file>]')
}

async function evidenceCommand(argv: string[]) {
	const [action, ...rest] = argv
	if (action === 'list') {
		const { values } = args(rest, { run: { type: 'string' } })
		return call('POST', '/api/issue/evidence', { action: 'list', run: values.run })
	}
	if (action === 'add') {
		const { values, positionals } = args(rest, { title: { type: 'string' }, label: { type: 'string' }, commit: { type: 'string' }, run: { type: 'string' } })
		const [file, ...words] = positionals
		if (!file || !values.title) throw new UsageError('evidence add: give the file and --title <what it shows>')
		const path = resolve(file)
		if (!existsSync(path)) throw new UsageError(`evidence add: ${path} does not exist`)
		const note = words.length ? await textOf(words) : undefined
		let prepared: ReturnType<typeof prepare>
		try {
			prepared = prepare(path)
		} catch (error) {
			throw new UsageError(`evidence add: ${(error as Error).message}`)
		}
		try {
			const added = await call('POST', '/api/issue/evidence', {
				action: 'add',
				run: values.run,
				path: prepared.file,
				poster: prepared.poster,
				clip: prepared.clip,
				title: values.title,
				label: values.label,
				note: note || undefined,
				// A capture of another checkout, such as a before taken on the base, names the commit it shows.
				head: values.commit ?? head()
			})
			return { ...added, ...(prepared.warning && { warning: prepared.warning }) }
		} finally {
			prepared.cleanup()
		}
	}
	if (action === 'remove') {
		const { values, positionals } = args(rest, { run: { type: 'string' } })
		if (!positionals[0]) throw new UsageError('evidence remove: give the id, as factory evidence list prints it')
		return call('POST', '/api/issue/evidence', { action: 'remove', id: positionals[0], run: values.run })
	}
	if (action === 'publish') {
		const { values } = args(rest, { to: { type: 'string' } })
		const pushed = await publishEvidence()
		const pr = await prUrlOrNone()
		// The body holds what the reviewer reads first, so it is brought up to date even when nothing new was pushed.
		if (pr) await writeNotes(pr)
		let commented: string | undefined
		if (values.to) {
			const plan = await call('POST', '/api/issue/evidence', { action: 'comment', to: values.to, login: await gh.login() })
			await gh.comment(String(plan.to), String(plan.body))
			await call('POST', '/api/issue/evidence', { action: 'commented', to: values.to })
			commented = String(plan.to)
		}
		return { ...pushed, prBody: pr ? 'updated' : 'no PR yet', ...(commented && { commented }) }
	}
	throw new UsageError('evidence: add, list, remove or publish')
}

async function previewCommand(argv: string[]) {
	const [action, ...rest] = argv
	const top = checkoutTop()
	if (action === 'up') {
		const { values, positionals: command } = args(rest, {
			apps: { type: 'string' },
			profile: { type: 'string' },
			url: { type: 'string', multiple: true },
			timeout: { type: 'string' }
		})
		let urls: PreviewUrl[]
		try {
			urls = parseUrlFlags(values.url ?? [])
		} catch (error) {
			throw new UsageError((error as Error).message)
		}
		if (urls.length) return previewOwn(top, urls, command, str(values.timeout))
		if (command.length) {
			throw new UsageError('preview up: say where the command serves the app: --url <name>=http://localhost:<port> -- <command>')
		}
		if (!usesBuncargo(top)) {
			throw new UsageError(
				`preview up: ${top} has no dev.config.ts, so there is no buncargo run to start. Give the start command the repository's AGENTS.md names and each address it serves: --url <name>=http://localhost:<port> -- <command>`
			)
		}
		let selection: string[]
		// Asked before anything starts, so a thread without an issue starts nothing.
		const status = await call('POST', '/api/issue/status', {})
		try {
			selection = devSelection({ apps: str(values.apps), profile: str(values.profile) }, (status.settings as { previewProfile?: string } | undefined)?.previewProfile)
		} catch (error) {
			throw new UsageError((error as Error).message)
		}
		const started = buncargoUp(top, selection)
		if (!started.urls.length) {
			const output = started.output
			await call('POST', '/api/issue/preview', { state: 'failed', error: (output || 'buncargo printed no URL').slice(-MAX_PREVIEW_ERROR) })
			throw new Error(`the dev environment did not start, and the page says so.\n${output}`)
		}
		const reached = await reach(started.urls, new URL(String(status.url)).hostname)
		const warning = [started.output, ...reached.notes].filter(Boolean).join('\n')
		const result = await call('POST', '/api/issue/preview', {
			state: 'up',
			urls: reached.urls,
			head: head(),
			stopsAt: started.stopsAt ?? undefined,
			error: warning ? warning.slice(-MAX_PREVIEW_ERROR) : undefined
		})
		return { ...result, urls: reached.urls, ...(started.stopsAt && { stopsAt: new Date(started.stopsAt).toISOString() }), ...(warning && { warning }) }
	}
	if (action === 'down') {
		const before = (await call('POST', '/api/issue/status', {})).preview as { state?: string } | null
		const own = ownStop(threadId!)
		const cargo = usesBuncargo(top) ? buncargoDown(top) : null
		const result = await call('POST', '/api/issue/preview', { state: 'down' })
		const warning = [
			own && !own.ok ? own.output : '',
			cargo && !cargo.ok ? cargo.output : '',
			!own && !cargo && before?.state === 'up' ? 'factory did not start this app, so it still runs: stop it the way you started it.' : ''
		]
			.filter(Boolean)
			.join('\n')
		return { ...result, ...(warning && { warning }) }
	}
	if (action === 'failed') {
		const reason = await textOf(rest)
		if (!reason) throw new UsageError('preview failed: give the reason, or - to read it from stdin')
		return call('POST', '/api/issue/preview', { state: 'failed', error: reason })
	}
	throw new UsageError('preview: up, down or failed')
}

/** The service keeps 2000 characters of an error. The cause is at the end of a start's output, so the end is kept. */
const MAX_PREVIEW_ERROR = 1900

/**
 * A project without buncargo. With a command, starts it outside this session and waits until every address
 * answers; without one, registers an app the thread started itself. Either way each loopback address goes on
 * the page under the host the page is read at, when the app answers there.
 */
async function previewOwn(top: string, given: PreviewUrl[], command: string[], timeout: string | undefined) {
	const seconds = timeout === undefined ? (command.length ? 180 : 10) : parseStrictNum(timeout)
	if (!Number.isFinite(seconds) || seconds < 0) throw new UsageError(`--timeout: ${timeout} is not a number of seconds`)
	// Asked before anything starts, so a thread without an issue starts nothing.
	const pageHost = new URL(String((await call('POST', '/api/issue/status', {})).url)).hostname
	let own: ReturnType<typeof ownStart> | null = null
	if (command.length) {
		try {
			own = ownStart(threadId!, top, command)
		} catch (error) {
			const message = (error as Error).message
			await call('POST', '/api/issue/preview', { state: 'failed', error: message.slice(0, MAX_PREVIEW_ERROR) }).catch(() => {})
			throw error
		}
	}
	const until = Date.now() + seconds * 1000
	let pending = given
	let exited = false
	for (;;) {
		const live = await Promise.all(pending.map((entry) => answers(entry.url)))
		pending = pending.filter((_, n) => !live[n])
		exited = !!own && !ownAlive(own)
		if (!pending.length || exited || Date.now() >= until) break
		await Bun.sleep(500)
	}
	if (pending.length) {
		const silent = pending.map((entry) => `${entry.name} (${entry.url})`).join(', ')
		if (!own) {
			throw new UsageError(
				`preview up: nothing answers at ${silent}. Start the app first, or let factory start it: --url <name>=<url> -- <command>`
			)
		}
		const what = `${exited ? 'The command exited before' : `After ${seconds} seconds the command was stopped:`} ${silent} ${exited ? 'answered' : 'did not answer (a slower start takes --timeout <seconds>)'}.\n$ ${command.join(' ')}`
		const reason = `${what}\n${ownLog(own)}`
		ownStop(threadId!)
		// The page keeps what failed and the end of the log, where a command says why it stopped.
		const tailBudget = MAX_PREVIEW_ERROR - what.length - 1
		const shown = reason.length > MAX_PREVIEW_ERROR && tailBudget > 0 ? `${what}\n${reason.slice(-tailBudget)}` : reason
		await call('POST', '/api/issue/preview', { state: 'failed', error: shown.slice(0, MAX_PREVIEW_ERROR) })
		throw new Error(`the dev environment did not start, and the page says so.\n${reason}`)
	}
	const { urls, notes } = await reach(given, pageHost)
	const warning = notes.join('\n')
	const result = await call('POST', '/api/issue/preview', { state: 'up', urls, head: head(), error: warning || undefined })
	return { ...result, urls, ...(own && { log: own.log }), ...(warning && { warning }) }
}

/** A brief runs to a thousand words, and an orchestrator that retypes it into `delegate_task` can change it.
 * So the brief goes to a file, and the child's task is one line that names the file. */
function withBriefFile(started: Record<string, unknown>) {
	const { brief, ...rest } = started
	if (typeof brief !== 'string') return started
	const briefFile = `/tmp/factory-brief-${rest.run}.md`
	writeFileSync(briefFile, `${brief}\n`)
	return {
		...rest,
		briefFile,
		task: `You run one stage of a factory issue. Your task is the brief in \`${briefFile}\`: read the whole file before anything else, then do what it says. It ends with how to report your result.`
	}
}

function print(value: unknown) {
	console.log(JSON.stringify(value, null, 2))
}

main(process.argv.slice(2)).catch((error) => {
	console.error(`factory: ${(error as Error).message}`)
	process.exit(1)
})

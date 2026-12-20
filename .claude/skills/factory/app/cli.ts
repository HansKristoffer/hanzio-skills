#!/usr/bin/env bun
// The only thing agents run. Every command talks to the machine's factory service over loopback
// HTTP, starting it first when it is not answering, and prints JSON. Usage: `bun cli.ts help`.
// COMMANDS is the one list of commands: its usage lines are both the help text and the flags the parser accepts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'
import { APP_DIR, appVersion, factoryHome, factoryPort, hasSystemd, isDefaultInstall, serverEnv, sh, startOutside, unitActive } from './env.ts'
import { parseUrlFlags, repoWebBase, type PreviewUrl } from './evidence.ts'
import * as gh from './gh.ts'
import { prepare, pushEvidence } from './media.ts'
import { answers, buncargoDown, buncargoFor, buncargoUp, devSelection, ownAlive, ownLog, ownStart, ownStop, reach } from './preview.ts'
import { withOverview, withSections } from './pr.ts'
import { pushTaken, takeIn } from './takein.ts'
import { UNIT, install, uninstall, unitInstalled } from './service.ts'
import { messageDigest } from './tickets.ts'
import { t3Binary } from './t3.ts'

class UsageError extends Error {}

/** Flag values as parseArgs gives them: a string for a flag with a value, true for a switch, a list for a repeated flag. */
type Values = Record<string, any>
type Command = {
	/** The synopsis, one line per form; a line that starts with spaces continues the one above. */
	usage: string[]
	/** A phrase in lower case goes beside a short usage line; sentences go under it. */
	about?: string[]
	/** Runs without the server: serve and service start it themselves. */
	local?: boolean
	/** What to print as JSON; undefined prints nothing. */
	run: (values: Values, positionals: string[]) => Promise<unknown>
}
type Section = { title: string; issue: boolean; commands: Command[] }

const port = (() => {
	try {
		return factoryPort()
	} catch (error) {
		console.error(`factory: ${(error as Error).message}`)
		process.exit(1)
	}
})()
const base = `http://127.0.0.1:${port}`
const threadId = process.env.T3CODE_THREAD_ID

// ---- talking to the service ----

async function call(method: string, path: string, body?: unknown, { allowMissing = false } = {}) {
	const res = await fetch(base + path, {
		method,
		headers: { 'content-type': 'application/json', ...(threadId && { 'x-factory-thread': threadId }) },
		...(body !== undefined && { body: JSON.stringify(body) })
	})
	const json = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as Record<string, any>
	if (allowMissing && res.status === 404) return {}
	if (!res.ok) throw new Error(String(json.error ?? `HTTP ${res.status}`))
	return json
}

const post = (path: string, body: unknown = {}) => call('POST', path, body)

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

// ---- keeping the server up ----

/** The installed unit (systemd) or agent (launchd) runs the default install, and restarts it when it exits. */
const supervised = () => isDefaultInstall(port) && (process.platform === 'linux' || process.platform === 'darwin') && unitInstalled()
const transientUnit = `factory-${port}`
const serveCommand = () => [process.execPath, join(APP_DIR, 'cli.ts'), 'serve']
const logPath = () => join(factoryHome(), 'server.log')

function logTail() {
	if (!existsSync(logPath())) return `${logPath()} does not exist`
	const lines = readFileSync(logPath(), 'utf8').trimEnd().split('\n').slice(-10)
	return `Last lines of ${logPath()}:\n${lines.join('\n')}`
}

/** Starts the server when it is not answering, and replaces one that runs other code. */
async function ensureServer(resolve = false) {
	const version = appVersion()
	const isCurrent = async () => (await health())?.version === version
	const running = await health()
	if (running?.version === version) return
	if (running?.appDir && running.appDir !== APP_DIR) {
		// An older service would silently ignore --resolve and start a build.
		if (resolve) throw new Error('The running Factory service is a different version. Sync Factory before resolving a ticket.')
		// Another checkout of the skill (a development copy, a thread's worktree of hanzio-skills) never
		// replaces the machine's server: it uses it, and says so.
		console.error(
			`factory: the server on port ${port} runs version ${running.version} from ${running.appDir}; this CLI is version ${version} from ${APP_DIR}. Using the running server.`
		)
		return
	}
	if (running) {
		await post('/api/shutdown').catch(() => {})
		await waitFor(async () => (await health())?.version !== running.version, 7000)
		if (supervised()) {
			if (await waitFor(isCurrent, 15_000)) return
			throw new Error(
				process.platform === 'linux'
					? `the factory unit restarted on another version; run: systemctl --user restart ${UNIT}`
					: 'the factory launchd agent restarted on another version; run: factory service install'
			)
		}
		// Give systemd time to collect the exiting transient unit before starting a replacement with the same name.
		if (hasSystemd()) await waitFor(async () => !unitActive(transientUnit), 3000)
	}
	if (!(await health())) {
		// systemd opens the log before the server runs, so its folder must exist on the first start.
		mkdirSync(factoryHome(), { recursive: true })
		const start = (detached: boolean) => startOutside({ unit: transientUnit, command: serveCommand(), env: serverEnv(port), log: logPath(), detached })
		let unit: string | null = null
		if (supervised() && process.platform === 'linux') {
			sh(['systemctl', '--user', 'start', UNIT])
			unit = UNIT
		} else {
			try {
				const started = start(false)
				unit = 'unit' in started ? started.unit : null
			} catch (error) {
				// Another concurrent CLI may have just started the same transient unit.
				if (!unitActive(transientUnit)) throw error
				unit = transientUnit
			}
		}
		if (unit && !(await waitFor(isCurrent, 5000))) {
			// A user manager that cannot run the unit (some containers and CI runners): run it as a plain
			// background process, which lasts until this thread's session ends, and say why.
			const status = sh(['systemctl', '--user', 'status', unit, '--no-pager', '-n', '5'])
			console.error(`factory: systemd could not start ${unit}, so the server runs as a background process of this session.\n${status.out}\n${logTail()}`)
			start(true)
		}
	}
	if (!(await waitFor(isCurrent, 8000))) {
		const now = await health()
		throw new Error(now ? `the server on port ${port} runs version ${now.version}, not ${version}` : `the factory server did not start.\n${logTail()}`)
	}
}

// ---- reading what the agent gives ----

function readFile(path: string | undefined, flag: string) {
	if (!path) return undefined
	if (!existsSync(path)) throw new UsageError(`${flag}: ${path} does not exist`)
	return readFileSync(path, 'utf8')
}

/** The text an agent passes: `-` reads it from stdin, so backticks and `$(...)` reach the service unchanged
 * instead of being run by the shell. People can still type it as words. */
async function textOf(positionals: string[]) {
	if (positionals.length === 1 && positionals[0] === '-') return (await Bun.stdin.text()).trimEnd()
	return positionals.join(' ')
}

/** A number the service checks: a missing or malformed one reaches it as NaN, sent as null, and is refused there. */
const strictNum = (value: string | undefined) => (value === undefined || value.trim() === '' ? Number.NaN : Number(value))

/** Exactly one of the flags, named in the error otherwise. */
function oneMode(command: string, modes: Record<string, unknown>, hint: string) {
	const given = Object.entries(modes).filter(([, value]) => value !== undefined && value !== false)
	if (given.length > 1) throw new UsageError(`${command}: give only one of ${Object.keys(modes).map((m) => `--${m}`).join(', ').replace(/, ([^,]+)$/, ' or $1')}`)
	if (!given.length) throw new UsageError(`${command}: ${hint}`)
	return given[0]![0]
}

const git1 = (...args: string[]) => sh(['git', ...args]).out || undefined
const head = () => git1('rev-parse', 'HEAD')
const checkoutTop = () => git1('rev-parse', '--show-toplevel') ?? process.cwd()

// ---- what several commands share ----

/** A new PR thread or a build's child can have no issue yet. Check before changing Git in either case. */
async function checkPrCheckout() {
	const status = await call('POST', '/api/issue/status', {}, { allowMissing: true })
	if (status.issue?.pipeline === 'resolve') throw new UsageError('Use resolve-issue for the authorised PR handoff')
}

/** Reads the PR as this thread's login and hands it to the service, which answers with the sync result. */
const sync = async () => post('/api/issue/pr/snapshot', { raw: await gh.readPr(await prUrl()) })

const prUrlOrNone = async () => ((await post('/api/issue/status')).issue as { prUrl?: string }).prUrl

async function prUrl() {
	const url = await prUrlOrNone()
	if (!url) throw new UsageError('this issue has no PR yet: run factory update --pr <url>')
	return url
}

/** Brings the reviewer notes in the PR's body up to date. The service links the factory page and the overview
 * from them only when told the repository is private. */
async function writeNotes(url: string) {
	const [repoPrivate, existingBody] = await Promise.all([gh.isPrivate(gh.parsePrUrl(url)), gh.prBody(url)])
	const plan = await post('/api/issue/pr/plan', { action: 'notes', repoPrivate })
	const overview = typeof plan.overview === 'string' ? plan.overview : null
	await gh.setBody(url, withOverview(withSections(existingBody, String(plan.sections)), overview))
}

/** Pushes the captures GitHub does not have yet. A push that fails is reported, never thrown: the captures
 * stay on the page, and the PR's body says so. */
async function publishEvidence() {
	const plan = await post('/api/issue/evidence', { action: 'plan' })
	const files = plan.files as { name: string; path: string }[]
	if (!plan.unpublished || !files.length) return { pushed: 0 }
	try {
		const { commit } = pushEvidence(process.cwd(), String(plan.ref), files, String(plan.message))
		const web = repoWebBase(git1('remote', 'get-url', 'origin') ?? '')
		await post('/api/issue/evidence', { action: 'published', commit, files: files.map((f) => f.name), base: web ?? undefined })
		return { pushed: Number(plan.unpublished), commit, ref: plan.ref }
	} catch (error) {
		const message = (error as Error).message
		await post('/api/issue/report', { text: `Captures could not be pushed to GitHub, so they show on the page only: ${message}`.slice(0, 1900) })
		return { pushed: 0, error: message }
	}
}

/** A brief runs to a thousand words, and an orchestrator that retypes it into `delegate_task` can change it.
 * So the brief goes to a file, and the child's task is one line that names the file. */
function briefInFile(file: string, brief: string, task: string) {
	writeFileSync(file, `${brief}\n`)
	return { briefFile: file, task: `${task} Your task is the brief in \`${file}\`: read the whole file before anything else, then do what it says.` }
}

const SUBMITTED_AS = { APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED', COMMENT: 'COMMENTED' } as const
type PlannedSubmit = { url: string; reviewId: number; event: keyof typeof SUBMITTED_AS }

/** Submits one pending review as this thread's login, which owns it, and tells the service. */
async function submitRound(round: PlannedSubmit) {
	const done = await gh.submitPendingReview(round.url, round.reviewId, round.event)
	const written = await post('/api/issue/review/written', { reviewId: round.reviewId, submittedAs: SUBMITTED_AS[round.event], submittedAt: done.submittedAt })
	return { written, url: done.url }
}

/** The service keeps 2000 characters of an error. The cause is at the end of a start's output, so the end is kept. */
const MAX_PREVIEW_ERROR = 1900

/**
 * A project without buncargo. With a command, starts it outside this session and waits until every address
 * answers; without one, registers an app the thread started itself. Either way each loopback address goes on
 * the page under the host the page is read at, when the app answers there.
 */
async function previewOwn(top: string, given: PreviewUrl[], command: string[], timeout: string | undefined) {
	const seconds = timeout === undefined ? (command.length ? 180 : 10) : strictNum(timeout)
	if (!Number.isFinite(seconds) || seconds < 0) throw new UsageError(`--timeout: ${timeout} is not a number of seconds`)
	// Asked before anything starts, so a thread without an issue starts nothing.
	const pageHost = new URL(String((await post('/api/issue/status')).url)).hostname
	let own: ReturnType<typeof ownStart> | null = null
	if (command.length) {
		try {
			own = ownStart(threadId!, top, command)
		} catch (error) {
			await post('/api/issue/preview', { state: 'failed', error: (error as Error).message.slice(0, MAX_PREVIEW_ERROR) }).catch(() => {})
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
		if (!own) throw new UsageError(`preview up: nothing answers at ${silent}. Start the app first, or let factory start it: --url <name>=<url> -- <command>`)
		const what = `${exited ? 'The command exited before' : `After ${seconds} seconds the command was stopped:`} ${silent} ${exited ? 'answered' : 'did not answer (a slower start takes --timeout <seconds>)'}.\n$ ${command.join(' ')}`
		const reason = `${what}\n${ownLog(own)}`
		ownStop(threadId!)
		// The page keeps what failed and the end of the log, where a command says why it stopped.
		const tailBudget = MAX_PREVIEW_ERROR - what.length - 1
		const shown = reason.length > MAX_PREVIEW_ERROR && tailBudget > 0 ? `${what}\n${reason.slice(-tailBudget)}` : reason
		await post('/api/issue/preview', { state: 'failed', error: shown.slice(0, MAX_PREVIEW_ERROR) })
		throw new Error(`the dev environment did not start, and the page says so.\n${reason}`)
	}
	const { urls, notes } = await reach(given, pageHost)
	const warning = notes.join('\n')
	const result = await post('/api/issue/preview', { state: 'up', urls, head: head(), error: warning || undefined })
	return { ...result, urls, ...(own && { log: own.log }), ...(warning && { warning }) }
}

async function cockpitData(scope: string | undefined, sync: 'cold' | 'force' | 'never') {
	const path = `/api/cockpit${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`
	if (sync === 'force') await post('/api/cockpit/refresh', { force: true })
	let data = await call('GET', path)
	if (data.cold === true && sync === 'cold') {
		await post('/api/cockpit/refresh', { force: true })
		data = await call('GET', path)
	}
	return data
}

// ---- the commands ----

const SECTIONS: Section[] = [
	{
		title: 'Issue commands (inside a T3 Code thread; the thread is the issue)',
		issue: true,
		commands: [
			{
				usage: [
					'start --title <t> [--body-file <path>] [--source <id>]',
					'start --resolve [--title <t>] [--body-file <path>] [--source <id>]',
					'start --pr <url> [--title <t>] [--body-file <path>] [--source <id>]',
					'start --pr <url> --review'
				],
				about: [
					'--pr takes in an open PR: puts this worktree\'s branch on its head, with the PR\'s branch as its upstream.',
					'The title defaults to the PR\'s, the source to its URL, and the body is what to do with it. With --review',
					'it is a review issue: rounds of review, merge held at never, nothing pushed.'
				],
				run: async (v) => {
					if (v.review && !v.pr) throw new UsageError('start --review: give the PR to review with --pr <url>')
					const body = readFile(v['body-file'], '--body-file')
					if (v.pr) await checkPrCheckout()
					const taken = v.pr ? await takeIn(v.pr, process.cwd()).catch((error) => { throw new UsageError(`start --pr: ${error.message}`) }) : undefined
					return post('/api/issue/start', { cwd: process.cwd(), title: v.title, body, source: v.source, taken, review: v.review, resolve: v.resolve })
				}
			},
			{ usage: ['status [--full]'], run: (v) => post('/api/issue/status', { full: v.full }) },
			{
				usage: ['run --stage research|plan|implement|review|land [--on plan|pr] [--context-file <path>] [--head <sha>]'],
				about: [
					'Prints the run, its target, and the task to hand the child, which names the file the brief is in.',
					'The service adds what the stage needs from stored results; a review takes no --context-file.'
				],
				run: async (v) => {
					if (!v.stage) throw new UsageError('run: --stage is required')
					const context = readFile(v['context-file'], '--context-file')
					// A review of the PR reviews the commit this worktree is on, unless told another.
					const reviewed = v.head ?? (v.stage === 'review' && v.on !== 'plan' ? head() : undefined)
					const { brief, ...started } = await post('/api/issue/run', {
						stage: v.stage,
						on: v.on,
						context,
						head: reviewed
					})
					if (typeof brief !== 'string') return started
					const task = briefInFile(`/tmp/factory-brief-${started.run}.md`, brief, 'You run one stage of a factory issue.')
					return { ...started, ...task, task: `${task.task} It ends with how to report your result.` }
				}
			},
			{
				usage: ['situation -'],
				about: ['patch ticket facts from a JSON object with the revision from factory status'],
				run: async (_, args) => post('/api/issue/situation', JSON.parse(await textOf(args)))
			},
			{
				usage: ['receipt --source <id> [--mirror <id>] [--approval <id>] --result present|missing|changed -'],
				about: ['record a message readback using the original approved body on stdin, storing only its digest'],
				run: async (v, args) => {
					const original = await textOf(args)
					if (!original.trim()) throw new UsageError('Give the approved message on stdin')
					return post('/api/issue/receipt', { ...v, digest: messageDigest(original) })
				}
			},
			{
				usage: ['report [--run <id>] [--done [--result-file <path>] | --failed] <text | ->'],
				about: ['- reads the text from stdin. A stage\'s --done needs its result, checked against the brief\'s shape.'],
				run: async (v, positionals) => {
					const text = await textOf(positionals)
					if (!text) throw new UsageError('report: give the text to report, or - to read it from stdin')
					if (v.done && v.failed) throw new UsageError('report: give --done or --failed, not both')
					if ((v.done || v.failed) && !v.run) throw new UsageError('--done and --failed need --run')
					if (v['result-file'] && !v.done) throw new UsageError('--result-file goes with --done')
					const raw = readFile(v['result-file'], '--result-file')
					let result: unknown
					try {
						result = raw === undefined ? undefined : JSON.parse(raw)
					} catch (error) {
						throw new UsageError(`--result-file: ${v['result-file']} is not JSON: ${(error as Error).message}`)
					}
					return post(v.run ? `/api/runs/${encodeURIComponent(v.run)}/report` : '/api/issue/report', { text, done: v.done, failed: v.failed, result })
				}
			},
			{
				usage: ['finding <id> --fixed <commit> | --declined - | --filed <url>'],
				run: async (v, [id, ...words]) => {
					const outcome = oneMode('finding', { fixed: v.fixed, declined: v.declined, filed: v.filed }, 'give the id and one of --fixed <commit>, --declined - (reason on stdin), --filed <url>')
					if (!id) throw new UsageError('finding: give the id and one of --fixed <commit>, --declined - (reason on stdin), --filed <url>')
					return post('/api/issue/finding', { id, outcome, note: v.fixed ?? v.filed ?? (await textOf(words)) })
				}
			},
			{ usage: ['update [--kind bug|feature] [--title <t>] [--pr <url>] [--merge ask|never]'], run: (v) => post('/api/issue/update', v) },
			{
				usage: [
					'ask --kind plan|question|blocked|merge --question <q> --recommend <text>',
					'    [--provisional] [--body-file <path>] [--option <label>]... [--replaces <id>]... [--head <sha>] [--round]'
				],
				about: [
					'A merge decision needs --head and has the options Merge and Do not merge. --round asks about',
					'going on past the review round budget. --replaces supersedes an open question. For --kind plan,',
					'--body-file may be omitted to attach the latest stored plan automatically.'
				],
				run: (v) =>
					post('/api/issue/ask', {
						kind: v.kind,
						question: v.question,
						recommend: v.recommend,
						provisional: v.provisional,
						body: readFile(v['body-file'], '--body-file'),
						options: v.option ?? [],
						replaces: v.replaces ?? [],
						head: v.head,
						round: v.round
					})
			},
			{
				usage: ['answer <decision> <text | ->', 'answer --codes -'],
				about: ['Use the codes shown in status.quickReplies (for example 1A, 2B). The whole reply must match.'],
				run: async (v, [decision, ...words]) => {
					if (v.codes) {
						if (!decision) throw new UsageError('answer --codes: give the reply or - for stdin')
						return post('/api/issue/answer', { codes: await textOf([decision, ...words]) })
					}
					const text = await textOf(words)
					if (!decision || !text) throw new UsageError('answer: give the decision id and the answer')
					return post('/api/issue/answer', { decision, text })
				}
			},
			{
				usage: [
					'close --outcome shipped|reviewed|resolved|handed-off|not-a-bug|duplicate|already-fixed|dropped [--deploy verified|unverified|none]',
					'      [--report-file <path>] <summary | ->'
				],
				run: async (v, positionals) =>
					post('/api/issue/close', { outcome: v.outcome, deploy: v.deploy, report: readFile(v['report-file'], '--report-file'), summary: await textOf(positionals) })
			},
			{
				usage: [
					'review saved [--pr <url|#n>] --head <sha> --recommend approve|request-changes|comment --blocking <n> --comments <n>',
					'             (--review-id <n> --review-url <url> | --chat) [--notes-file <path>]'
				],
				about: [
					'Records the round a review issue saved as a pending review (or gave in the thread with --chat), as this',
					'thread\'s gh login. --review-id on a chat round turns that round pending. Optional --notes-file stores',
					'private Needs your eyes notes shown in the factory review drawer (never posted to GitHub).',
					'Prints { round, since } (plus pr on a stack): since is the previous round\'s head.'
				],
				run: async (v) =>
					post('/api/issue/review/saved', {
						pr: v.pr,
						head: v.head,
						recommend: v.recommend,
						blocking: strictNum(v.blocking),
						comments: strictNum(v.comments),
						// The login that saved the review, which the service checks before it treats a missing review as discarded.
						login: await gh.login(),
						reviewId: v['review-id'] === undefined ? undefined : strictNum(v['review-id']),
						reviewUrl: v['review-url'],
						reviewerNotes: readFile(v['notes-file'], '--notes-file'),
						chat: v.chat
					})
			},
			{
				usage: ['review submit approve|request-changes|comment [--pr <url|#n> | --all]'],
				about: [
					'Only on the user\'s word in this thread: submits the latest round\'s pending review as this gh login.',
					'Refused unless that round is pending and this login saved it.'
				],
				run: async (v, [event, ...extra]) => {
					if (!event || extra.length) throw new UsageError('review submit: give one of approve, request-changes, comment')
					const planned = (await post('/api/issue/review/submit', { event, login: await gh.login(), pr: v.pr, all: v.all })) as PlannedSubmit | { items: PlannedSubmit[] }
					if (!('items' in planned)) {
						const { written, url } = await submitRound(planned)
						return { ...written, url }
					}
					const submitted = []
					for (const round of planned.items) {
						const { written, url } = await submitRound(round)
						submitted.push({ ...written, pr: round.url, url })
					}
					return { submitted }
				}
			},
			{
				usage: ['review discard [--pr <url|#n>]'],
				about: [
					'Only on the user\'s word in this thread: deletes the latest round\'s pending review, under the same rule,',
					'so the next round runs now.'
				],
				run: async (v, positionals) => {
					if (positionals.length) throw new UsageError(`review discard: unexpected argument ${positionals[0]}`)
					const round = (await post('/api/issue/review/discard', { login: await gh.login(), pr: v.pr })) as { url: string; reviewId: number }
					await gh.deletePendingReview(round.url, round.reviewId)
					return post('/api/issue/review/discarded', { reviewId: round.reviewId })
				}
			},
			{
				usage: ['review handled <round-id>'],
				about: ['clear a merged PR follow-up after the user decided, without posting to GitHub'],
				run: async (_, [roundId, ...rest]) => {
					if (!roundId || rest.length) throw new UsageError('review handled: give one round id from review status followups')
					return post('/api/issue/review/handled', { roundId })
				}
			},
			{ usage: ['review status'], about: ['every round with its state, and what the issue waits for'], run: () => post('/api/issue/review/status') }
		]
	},
	{
		title: 'The review on GitHub (gh runs here, as this thread\'s login)',
		issue: true,
		commands: [
			{ usage: ['pr sync'], about: ['read the PR, store it, print what needs action and the gate'], run: sync },
			{
				usage: ['pr ready', 'pr ready --request'],
				about: [
					'Publishes captures, marks the PR ready, and writes the reviewer notes. --request requests',
					'settings.reviewers once checks pass and bots are done.'
				],
				run: async (v) => {
					if (v.request) {
						await sync()
						const plan = await post('/api/issue/pr/plan', { action: 'request' })
						const reviewers = plan.reviewers as string[]
						if (reviewers.length) await gh.addReviewers(String(plan.url), reviewers)
						return post('/api/issue/pr/written', { action: 'requested', reviewers })
					}
					// The captures go up first, so the body that goes ready already shows them.
					const evidence = await publishEvidence()
					const url = await prUrl()
					await gh.markReady(url)
					await writeNotes(url)
					await post('/api/issue/pr/written', { action: 'ready' })
					return { ...(await sync()), evidence }
				}
			},
			{
				usage: ['pr push'],
				about: ['push HEAD to the branch of a PR the issue took in (start --pr)'],
				run: async () => {
					await checkPrCheckout()
					let pushed: ReturnType<typeof pushTaken>
					try {
						pushed = pushTaken(process.cwd())
					} catch (error) {
						throw new UsageError(`pr push: ${(error as Error).message}`)
					}
					// A stage's child pushes from its own thread, which is no issue: the push stands, the line is skipped.
					await post('/api/issue/report', { text: `Pushed ${pushed.pushed.slice(0, 7)} to ${pushed.to}` }).catch(() => {})
					return pushed
				}
			},
			{
				usage: ['pr review'],
				about: ['post the last internal review\'s findings on the PR as one review comment'],
				run: async () => {
					const plan = await post('/api/issue/pr/plan', { action: 'review', login: await gh.login() })
					await gh.review(String(plan.url), String(plan.body))
					return post('/api/issue/pr/written', { action: 'reviewed', findings: plan.findings })
				}
			},
			{
				usage: ['pr reply <item> --fixed <commit> [-] | --declined - | --answered -'],
				run: async (v, [item, ...words]) => {
					const outcome = oneMode('pr reply', { fixed: v.fixed, declined: v.declined, answered: v.answered }, 'give the item and one of --fixed <commit>, --declined -, --answered -')
					if (!item) throw new UsageError('pr reply: give the item and one of --fixed <commit>, --declined -, --answered -')
					const text = words.length ? await textOf(words) : undefined
					if (outcome !== 'fixed' && !text) throw new UsageError(`pr reply --${outcome}: give the reply on stdin with -`)
					const plan = await post('/api/issue/pr/plan', { action: 'reply', item, outcome, commit: v.fixed, text, login: await gh.login() })
					const url = String(plan.url)
					if (plan.commit && !(await gh.contains(gh.parsePrUrl(url), String(plan.head), String(plan.commit)))) {
						throw new UsageError(`pr reply --fixed: ${plan.commit} is not in the PR's head ${String(plan.head).slice(0, 7)}; push it first`)
					}
					const ids: string[] = []
					if (plan.thread) ids.push(await gh.replyInThread(String(plan.thread), String(plan.body)))
					else await gh.comment(url, String(plan.body))
					if (plan.resolve) await gh.resolveThread(String(plan.thread))
					return post('/api/issue/pr/written', { action: 'reply', item, outcome, commit: plan.commit ?? undefined, note: text?.slice(0, 2000), resolved: plan.resolve, ids })
				}
			},
			{
				usage: ['pr ignore <item> [<reason | ->]'],
				run: async (_, [item, ...words]) => {
					if (!item) throw new UsageError('pr ignore: give the item id')
					return post('/api/issue/pr/written', { action: 'ignore', item, note: (await textOf(words)) || undefined })
				}
			},
			{
				usage: ['pr round -'],
				about: ['post the round\'s summary, ask again each reviewer who has not approved, close the round'],
				run: async (_, positionals) => {
					const text = await textOf(positionals)
					if (!text) throw new UsageError("pr round: give the round's summary on stdin with -")
					const plan = await post('/api/issue/pr/plan', { action: 'round', text, login: await gh.login() })
					const url = String(plan.url)
					await gh.comment(url, String(plan.body))
					const again = plan.rerequest as string[]
					const ref = gh.parsePrUrl(url)
					await Promise.all(again.map((reviewer) => gh.requestAgain(ref, reviewer)))
					return post('/api/issue/pr/written', { action: 'round', reviewers: again })
				}
			},
			{ usage: ['gate'], about: ['sync, then print the merge gate'], run: async () => (await sync()).gate },
			{ usage: ['risk --head <sha> --none | --rule <text>'], run: (v) => post('/api/issue/risk', v) },
			{
				usage: ['wait --on checks|bots|review|merge|deploy [--until <ISO time>] [--note <text>] | wait --clear [--on <kind>]', 'wait --on reply [--until <ISO time>] --note <text>', 'wait --on limit --until <ISO time> [--note <text>]'],
				about: [
					'--until: the service wakes this thread then. Optional on reply when Factory watches the tracker source',
					'(GitHub or connected Linear); required for unwatched sources and limit. Ticket waits survive reports until cleared by kind.'
				],
				run: (v) => post('/api/issue/wait', v)
			},
			{
				usage: ['note', 'note <text | -> | note --clear'],
				about: [
					'Prints the note on this issue\'s piece of work, which the user reads in the Cockpit, or replaces it (at most',
					'280 characters, shown in full on the Cockpit and Standup rows) or removes it, printing the note it replaced.'
				],
				run: async (v, positionals) => {
					const text = await textOf(positionals)
					if (v.clear && positionals.length) throw new UsageError('note: give the text or --clear, not both')
					if (!v.clear && positionals.length && !text.trim()) throw new UsageError('note: give non-empty text, or use --clear to remove the note')
					return post('/api/issue/note', v.clear ? { text: '' } : positionals.length ? { text } : {})
				}
			}
		]
	},
	{
		title: 'What the reviewer looks at (git, ffmpeg and buncargo run here, in this checkout)',
		issue: true,
		commands: [
			{
				usage: ['overview brief'],
				about: [
					'The target and the task for the child that writes the PR\'s overview page with the summarize-pr',
					'skill, and the page\'s path. The brief goes to a file the task names.'
				],
				run: async () => {
					const { brief, ...started } = await post('/api/issue/overview', { action: 'brief' })
					mkdirSync(String(started.folder), { recursive: true })
					return { ...started, ...briefInFile(join(String(started.folder), 'brief.md'), brief, "You write the overview page of a factory issue's PR.") }
				}
			},
			{
				usage: ['overview put [<file>]'],
				about: [
					'Store the page the child wrote (by default the path overview brief printed), serve it from the',
					'issue\'s page, and link it at the top of the PR\'s body in a private repository.'
				],
				run: async (_, [file]) => {
					const stored = await post('/api/issue/overview', { action: 'put', path: file ? resolve(file) : undefined })
					const pr = await prUrlOrNone()
					if (pr) await writeNotes(pr)
					return { ...stored, prBody: pr ? 'updated' : 'no PR yet' }
				}
			},
			{
				usage: ['evidence add <file> --title <t> [--label before|after] [--commit <sha>] [--run <id>] [<note> | -]'],
				about: [
					'A screenshot (png, jpg, webp, gif) or a video (mp4, webm, mov) of the change, shown on the issue\'s',
					'page. Two captures under one title, labelled before and after, show side by side. The same title',
					'and label again replaces the capture. --commit names the commit a capture shows when that is not',
					'this checkout\'s HEAD, such as a before taken in a checkout of the base.'
				],
				run: async (v, [file, ...words]) => {
					if (!file || !v.title) throw new UsageError('evidence add: give the file and --title <what it shows>')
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
						const added = await post('/api/issue/evidence', {
							action: 'add',
							run: v.run,
							path: prepared.file,
							poster: prepared.poster,
							clip: prepared.clip,
							title: v.title,
							label: v.label,
							note: note || undefined,
							// A capture of another checkout, such as a before taken on the base, names the commit it shows.
							head: v.commit ?? head()
						})
						return { ...added, ...(prepared.warning && { warning: prepared.warning }) }
					} finally {
						prepared.cleanup()
					}
				}
			},
			{ usage: ['evidence list [--run <id>]'], run: (v) => post('/api/issue/evidence', { action: 'list', run: v.run }) },
			{
				usage: ['evidence remove <id> [--run <id>]'],
				run: async (v, [id]) => {
					if (!id) throw new UsageError('evidence remove: give the id, as factory evidence list prints it')
					return post('/api/issue/evidence', { action: 'remove', id, run: v.run })
				}
			},
			{
				usage: ['evidence publish [--to <issue or PR url>]'],
				about: [
					'Push the captures to a ref on GitHub and show them in the PR\'s body; --to also posts them as one',
					'comment there. pr ready publishes too.'
				],
				run: async (v) => {
					const pushed = await publishEvidence()
					const pr = await prUrlOrNone()
					// The body holds what the reviewer reads first, so it is brought up to date even when nothing new was pushed.
					if (pr) await writeNotes(pr)
					let commented: string | undefined
					if (v.to) {
						const plan = await post('/api/issue/evidence', { action: 'comment', to: v.to, login: await gh.login() })
						await gh.comment(String(plan.to), String(plan.body))
						await post('/api/issue/evidence', { action: 'commented', to: v.to })
						commented = String(plan.to)
					}
					return { ...pushed, prBody: pr ? 'updated' : 'no PR yet', ...(commented && { commented }) }
				}
			},
			{
				usage: ['preview up [--apps <a,b> | --profile <name>]', 'preview up --url <name>=<url>... [--timeout <seconds>] -- <command>'],
				about: [
					'With a local or matching external buncargo config, start detached and publish the ready apps.',
					'Neither flag starts the settings\' previewProfile, or buncargo\'s default without one.',
					'Without one: run the project\'s start command outside this session, with this environment, wait',
					'until every URL answers (180 seconds), and put them on the page. Without a command, the URLs of an',
					'app you started are registered.',
					'Either way a localhost URL goes on the page under the host the page is read at when it answers there;',
					'one that answers on this machine only stays, with a warning that gives the ssh -L line to reach it.'
				],
				run: async (v, command) => {
					const top = checkoutTop()
					let urls: PreviewUrl[]
					try {
						urls = parseUrlFlags(v.url ?? [])
					} catch (error) {
						throw new UsageError((error as Error).message)
					}
					if (urls.length) return previewOwn(top, urls, command, v.timeout)
					if (command.length) throw new UsageError('preview up: say where the command serves the app: --url <name>=http://localhost:<port> -- <command>')
					const launcher = buncargoFor(top)
					if (!launcher) {
						throw new UsageError(
							`preview up: ${top} has no dev.config.ts or matching external buncargo setup. Give the start command the repository's AGENTS.md names and each address it serves: --url <name>=http://localhost:<port> -- <command>`
						)
					}
					// Asked before anything starts, so a thread without an issue starts nothing.
					const status = await post('/api/issue/status')
					let selection: string[]
					try {
						selection = devSelection({ apps: v.apps, profile: v.profile }, status.settings?.previewProfile)
					} catch (error) {
						throw new UsageError((error as Error).message)
					}
					const revision = head()
					const started = buncargoUp(top, threadId!, launcher, selection)
					const reached = await reach(started.urls, new URL(String(status.url)).hostname)
					if (!reached.urls.length || revision !== head()) {
						const error = started.output || (reached.urls.length ? 'HEAD moved during startup' : 'buncargo reported no ready web app')
						await post('/api/issue/preview', { state: 'failed', error: error.slice(-MAX_PREVIEW_ERROR) })
						throw new Error(`the dev environment did not start, and the page says so.\n${error}`)
					}
					const warning = reached.notes.join('\n')
					const result = await post('/api/issue/preview', {
						state: 'up',
						urls: reached.urls,
						head: revision,
						stopsAt: started.stopsAt ?? undefined,
						error: warning ? warning.slice(-MAX_PREVIEW_ERROR) : undefined
					})
					return { ...result, urls: reached.urls, ...(started.stopsAt && { stopsAt: new Date(started.stopsAt).toISOString() }), ...(warning && { warning }) }
				}
			},
			{
				usage: ['preview down'],
				about: ['stop what preview up started'],
				run: async () => {
					const top = checkoutTop()
					const before = (await post('/api/issue/status')).preview as { state?: string } | null
					const own = ownStop(threadId!)
					const cargo = buncargoDown(top, threadId!)
					const result = await post('/api/issue/preview', { state: 'down' })
					const warning = [
						own && !own.ok ? own.output : '',
						cargo && !cargo.ok ? cargo.output : '',
						!own && !cargo && before?.state === 'up' ? 'Factory has no record of starting this app here. Any existing run was left alone.' : ''
					]
						.filter(Boolean)
						.join('\n')
					return { ...result, ...(warning && { warning }) }
				}
			},
			{
				usage: ['preview failed <reason | ->'],
				about: ['say on the page why it did not start'],
				run: async (_, positionals) => {
					const reason = await textOf(positionals)
					if (!reason) throw new UsageError('preview failed: give the reason, or - to read it from stdin')
					return post('/api/issue/preview', { state: 'failed', error: reason })
				}
			}
		]
	},
	{
		title: 'Anywhere',
		issue: false,
		commands: [
			{ usage: ['settings'], about: ['the settings an issue started here would get'], run: () => post('/api/settings/resolve', { cwd: process.cwd() }) },
			{
				usage: [
					'new --title <t> | --pr <url> [--body-file <path>] [--source <id>] [--merge ask|never] [--again]',
					'new --resolve --source <ticket> | --title <t> [--body-file <path>] [--again]',
					'new --pr <url> --review [--stack] [--source <id>]'
				],
				about: [
					'Starts a thread. With --review it reviews someone else\'s open, ready PR in rounds, on',
					'reviewPipeline.orchestrator; --stack resolves the full stack chained from that PR and tracks all',
					'ready PRs in one thread. With --resolve the thread works a support ticket using resolve-issue.',
					'Give its stable URL, or a title and sanitised report. A person merges any fix.'
				],
				run: async (v) => {
					if (v.review && !v.pr) throw new UsageError('new --review: give the PR to review with --pr <url>')
					if (v.stack && !v.review) throw new UsageError('new --stack: --stack goes with --review --pr <url>')
					const body = readFile(v['body-file'], '--body-file')
					return post('/api/threads', { cwd: process.cwd(), title: v.title, body, source: v.source, merge: v.merge, again: v.again, pr: v.pr, review: v.review, stack: v.stack, resolve: v.resolve })
				}
			},
			{
				usage: ['drop <issue> [<reason | ->]'],
				about: ['close an open issue as dropped, from outside its thread'],
				run: async (_, [issue, ...words]) => {
					if (!issue) throw new UsageError('drop: give the issue id, as factory board lists it')
					const reason = await textOf(words)
					return post(`/api/issues/${encodeURIComponent(issue)}/drop`, { reason: reason || undefined })
				}
			},
			{
				usage: ['board'],
				run: async () => {
					const board = await call('GET', '/api/board')
					const issues = (board.issues as Record<string, unknown>[]).map(({ id, title, repo, stage, pipeline, source, needsYou, threadLink }) => ({
						id,
						title,
						repo,
						stage,
						...(pipeline !== 'build' && { pipeline }),
						source,
						needsYou,
						threadLink
					}))
					return { open: board.open, needsYou: board.needsYou, limited: board.limited, failing: board.failing, issues }
				}
			},
			{
				usage: ['ninja reconcile -'],
				about: ['record a verified external action from JSON on stdin. For a message, approvedText and postedText are hashed locally.'],
				run: async (_, args) => {
					const { approvedText, postedText, ...data } = JSON.parse(await textOf(args))
					if (data.kind === 'message') {
						if (!approvedText?.trim() || !postedText?.trim()) throw new UsageError('Give approvedText and postedText')
						data.digest = messageDigest(approvedText)
						data.readback = messageDigest(postedText)
					}
					return post('/api/ninja/reconcile', data)
				}
			},
			{
				usage: ['ninja [--view brief|changes|monitor|handover|conversations|all] [--ticket <ID>] [--reviewer <login>] [--cached]', 'ninja --pause | --resume | --seen <token> | --checked <token>'],
				about: ['read the Ninja shift or change pickup and read markers explicitly'],
				run: (v) => {
					const actions = ['pause', 'resume', 'seen', 'checked'].filter((key) => v[key] !== undefined)
					if (!actions.length) return post('/api/ninja/read', { view: v.view, ticket: v.ticket, reviewer: v.reviewer, sync: v.cached ? false : undefined })
					if (actions.length !== 1 || v.view || v.ticket || v.reviewer || v.cached) throw new UsageError('Use one Ninja control at a time')
					return post('/api/ninja/control', { action: actions[0], token: v.seen ?? v.checked })
				}
			},
			{
				usage: ['cockpit [--scope <raw>] [--refresh] [--cached]'],
				run: (v) => cockpitData(v.scope, v.refresh ? 'force' : v.cached ? 'never' : 'cold')
			},
			{
				usage: ['follow <url>'],
				about: ['follow a GitHub pull request or issue, or a Linear issue, in the Cockpit\'s Following'],
				run: async (_, positionals) => {
					if (positionals.length !== 1) throw new UsageError('follow: give the link of one GitHub pull request or issue, or one Linear issue')
					const res = await post('/api/cockpit/follow', { url: positionals[0] })
					if (res.ok === false) throw new Error(String(res.error ?? 'could not follow it'))
					return res
				}
			},
			{
				usage: ['unfollow <url | alias>'],
				about: ['stop following it; commenting on it again does not follow it again'],
				run: async (_, positionals) => {
					if (positionals.length !== 1) throw new UsageError('unfollow: give the link or the alias of one followed thread, as factory following lists it')
					const given = positionals[0]!
					return post('/api/cockpit/unfollow', /^https?:\/\//i.test(given) ? { url: given } : { alias: given })
				}
			},
			{
				usage: ['following [--json] [--cached]'],
				about: ['the threads the Cockpit follows, those with news first; --cached skips the first sync'],
				run: async (v) => {
					const data = await cockpitData(undefined, v.cached ? 'never' : 'cold')
					const following = (data.following ?? []) as { alias: string; title: string; url: string; state: string; headline: string; unseenCount: number }[]
					if (v.json) return following
					if (!following.length) console.log('Following nothing yet. factory follow <url> adds a thread.')
					for (const f of following) console.log(`${f.unseenCount > 0 ? '•' : ' '} ${f.alias}  ${f.state}  ${f.headline}\n  ${f.title}\n  ${f.url}`)
					return undefined
				}
			},
			{ usage: ['history [--days <n>]'], run: (v) => call('GET', `/api/history?days=${encodeURIComponent(v.days ?? '7')}`) },
			{
				usage: ['ruling list [--repo <owner/name>] [--all]'],
				about: ['list remembered standing rulings applied to stage briefs'],
				run: (v) => {
					const qs = new URLSearchParams()
					if (v.repo) qs.set('repo', v.repo)
					if (v.all) qs.set('all', '1')
					return call('GET', `/api/rulings${qs.size ? `?${qs}` : ''}`)
				}
			},
			{
				usage: ['ruling add --repo <owner/name> [--days <n>] <text | ->'],
				about: ['add a standing ruling for a repository (optional expiry in days)'],
				run: async (v, positionals) => {
					const text = await textOf(positionals)
					if (!v.repo || !text) throw new UsageError('ruling add: give --repo <owner/name> and the ruling text (or - on stdin)')
					const days = v.days === undefined ? undefined : strictNum(v.days)
					return post('/api/rulings', { repo: v.repo, text, ...(days !== undefined && { days }) })
				}
			},
			{
				usage: ['ruling expire <id>'],
				about: ['expire a remembered standing ruling so future briefs stop receiving it'],
				run: async (_, [id]) => {
					if (!id) throw new UsageError('ruling expire: give the ruling id, such as ru_1a2b3c4d')
					return post(`/api/rulings/${encodeURIComponent(id)}/expire`, {})
				}
			},
			{
				usage: ['replay [--repo <owner/name>] [--days <n>] [--max-lines <n>] [--risk-path <glob>]... [--fail-on-leak]'],
				about: [
					'Replay historical closed issues against candidate risk-floor settings and report leaks vs added holds.',
					'With --fail-on-leak, exits 2 when any previously held or rejected issue would now clear the floor.'
				],
				run: async (v) => {
					const days = v.days === undefined ? undefined : strictNum(v.days)
					const maxLines = v['max-lines'] === undefined ? undefined : strictNum(v['max-lines'])
					const riskPaths = v['risk-path'] as string[] | undefined
					const result = await post('/api/replay', {
						...(v.repo && { repo: v.repo }),
						...(days !== undefined && { days }),
						...(maxLines !== undefined && { maxLines }),
						...(riskPaths?.length && { riskPaths })
					})
					if (v['fail-on-leak'] && Array.isArray(result.leaks) && result.leaks.length > 0) {
						console.log(JSON.stringify(result, null, 2))
						process.exit(2)
					}
					return result
				}
			},
			{
				usage: ['inbox [--json] [--hook]'],
				about: [
					'Open issues waiting on a person (decisions, stuck threads, ready reviews).',
					'--hook prints nothing when empty and a compact plain-text summary otherwise, for agent hooks.'
				],
				run: async (v) => {
					const board = await call('GET', '/api/board')
					const items = (board.issues as Record<string, any>[])
						.filter((i) => i.needsYou)
						.map((i) => {
							const openDecisions = ((i.decisions ?? []) as Record<string, any>[])
								.filter((d) => d.answer === null && !d.supersededBy)
								.map((d) => ({
									id: d.id,
									kind: d.kind,
									provisional: !!d.provisional,
									question: String(d.question ?? '').split('\n')[0]
								}))
							return {
								id: i.id,
								title: i.title,
								repo: i.repo,
								stage: i.stage,
								status: i.derived?.label ?? (i.stuck ? 'Stuck' : 'Needs you'),
								url: i.url,
								threadLink: i.threadLink,
								requestThreadLink: i.requestThreadLink,
								reviewInChat: i.reviewInChat,
								source: i.source,
								prUrl: i.prUrl,
								decisions: openDecisions
							}
						})
					if (v.hook) {
						if (!items.length) return undefined
						const lines = [`factory: ${items.length} open issue${items.length === 1 ? '' : 's'} need your attention.`]
						for (const item of items.slice(0, 8)) {
							const firstQ = item.decisions[0]?.question
							const target = item.threadLink && (item.reviewInChat || item.status === 'Check Support replies' || item.decisions.some((d) => d.kind !== 'merge'))
								? item.threadLink : item.status === 'T3 request' ? item.requestThreadLink || item.url : item.url
							lines.push(`- [${item.repo}] ${item.title}: ${firstQ ?? item.status} (${target})`)
						}
						if (items.length > 8) lines.push(`- ...and ${items.length - 8} more`)
						console.log(lines.join('\n'))
						return undefined
					}
					return { needsYou: items.length, items }
				}
			},
			{
				usage: ['doctor'],
				about: ['check server health, service unit, t3, gh auth, webhook delivery and repo factory.config.yaml; exits 1 on failure'],
				local: true,
				run: async () => {
					type Check = { name: string; status: 'ok' | 'warn' | 'failed'; detail: string }
					const checks: Check[] = []
					const running = await health()
					const version = appVersion()
					if (!running) {
						checks.push({ name: 'server', status: 'failed', detail: `not reachable on 127.0.0.1:${port} (start with: factory service install, or factory serve)` })
					} else if (running.version !== version) {
						checks.push({ name: 'server', status: 'warn', detail: `running version ${running.version}, CLI is ${version}` })
					} else {
						checks.push({ name: 'server', status: 'ok', detail: `healthy on 127.0.0.1:${port} (${running.version})` })
					}
					checks.push({
						name: 'service',
						status: unitInstalled() ? 'ok' : 'warn',
						detail: unitInstalled() ? 'service unit installed' : 'service unit not installed (run: factory service install)'
					})
					const t3Bin = t3Binary()
					const t3Res = sh([t3Bin, '--version'])
					checks.push({
						name: 't3',
						status: t3Res.ok ? 'ok' : 'failed',
						detail: t3Res.ok ? `${t3Bin} (${t3Res.out.split('\n')[0]})` : `${t3Bin} not runnable: ${t3Res.err || t3Res.out}`
					})
					const ghRes = await gh.gh(['auth', 'status'])
					checks.push({
						name: 'gh',
						status: ghRes.ok ? 'ok' : 'failed',
						detail: ghRes.ok ? 'authenticated' : ghRes.err || ghRes.out || 'not authenticated'
					})
					if (running) {
						try {
							const mcp = await call('GET', '/api/mcp')
							const ev = mcp.t3Events as { state?: string; error?: string } | undefined
							if (ev) {
								const status = ev.state === 'live' ? 'ok' : 'warn'
								checks.push({ name: 't3Events', status, detail: ev.error ? `${ev.state}: ${ev.error}` : String(ev.state ?? 'unknown') })
							}
						} catch (error) {
							checks.push({ name: 't3Events', status: 'warn', detail: (error as Error).message })
						}
						try {
							const wh = await call('GET', '/api/webhook')
							const failed = ((wh.deliveries ?? []) as { state?: string }[]).filter((d) => d.state === 'failed').length
							checks.push({
								name: 'webhook',
								status: failed > 0 ? 'warn' : 'ok',
								detail: !wh.url ? 'not configured' : failed > 0 ? `${failed} failed delivery post(s)` : `configured (${wh.url})`
							})
						} catch (error) {
							checks.push({ name: 'webhook', status: 'warn', detail: (error as Error).message })
						}
						const inGit = sh(['git', 'rev-parse', '--show-toplevel']).ok
						if (inGit) {
							try {
								const resolved = await post('/api/settings/resolve', { cwd: process.cwd() })
								checks.push({
									name: 'config',
									status: resolved.configError ? 'failed' : 'ok',
									detail: resolved.configError ? String(resolved.configError) : `${resolved.repo} (store: ${resolved.store})`
								})
							} catch (error) {
								checks.push({ name: 'config', status: 'warn', detail: (error as Error).message })
							}
						}
					}
					const ok = !checks.some((c) => c.status === 'failed')
					console.log(JSON.stringify({ ok, checks }, null, 2))
					if (!ok) process.exit(1)
					return undefined
				}
			},
			{
				usage: ['mcp'],
				about: ['the MCP server\'s addresses, on this machine and the tailnet, and the', 'commands that add it to Claude Code and Codex, with the webhook\'s state'],
				run: () => call('GET', '/api/mcp')
			},
			{
				usage: ['serve'],
				about: ['run the server in the foreground'],
				local: true,
				run: async () => {
					const { detectTailnet, startServer } = await import('./server.ts')
					const server = startServer({ home: factoryHome(), port, tailnet: await detectTailnet(), retryTailnet: true, onShutdown: () => process.exit(0) })
					const stop = () => void server.shutdown().then(() => process.exit(0))
					process.on('SIGTERM', stop)
					process.on('SIGINT', stop)
					console.log(`factory ${server.version} listening on 127.0.0.1:${port}`)
					return undefined
				}
			},
			{
				usage: ['workflows sync [--target <dir>]'],
				about: ['bundle workflows/ into ~/.t3/workflows/ for T3 hot-reload'],
				run: (v) => call('POST', '/api/workflows/sync', { ...(v.target && { targetDir: v.target }) })
			},
			{
				usage: ['workflows status'],
				about: ['show workflow config, synced directory and active workflow runs'],
				run: () => call('GET', '/api/workflows/status')
			},
			{
				usage: ['workflows start [--entry research|plan|implement|review] [--scope build|review]'],
				about: ['hand the current Factory issue over to a durable T3 workflow'],
				run: (v) => {
					if (!threadId) throw new UsageError('workflows start: run inside a registered Factory T3 thread (T3CODE_THREAD_ID)')
					return post('/api/issue/workflow/start', { entry: v.entry, scope: v.scope })
				}
			},
			{
				usage: ['workflows cancel [--issue <id>] [--reason <text>]'],
				about: ['cancel an active T3 workflow and return ownership to the thread'],
				run: (v) => call('POST', '/api/issue/workflow/cancel', { issue: v.issue ?? threadId, reason: v.reason })
			},
			{
				usage: ['service install|uninstall'],
				about: ['keep the server up across reboots'],
				local: true,
				run: async (_, [action]) => {
					if (action === 'uninstall') return uninstall()
					if (action !== 'install') throw new UsageError('service: install or uninstall')
					mkdirSync(factoryHome(), { recursive: true })
					const result = install(serveCommand(), serverEnv(port), logPath(), transientUnit)
					await waitFor(async () => !!(await health()), 8000)
					return { ...result, health: await health() }
				}
			}
		]
	}
]

// ---- the table drives parsing and help ----

/** The command's name: the leading words of its first usage line, such as `pr reply`. */
const nameOf = (command: Command) => command.usage[0]!.split(' ').filter((word, i, words) => words.slice(0, i + 1).every((w) => /^[a-z]+$/.test(w))).join(' ')

/** The flags in the usage lines: `--name <value>` or `--name a|b` takes a value, `...` after it repeats it, and any
 * other `--name` is a switch. */
function optionsOf(command: Command): ParseArgsOptionsConfig {
	const options: ParseArgsOptionsConfig = {}
	for (const line of command.usage) {
		for (const [, name, value, after] of line.matchAll(/--([a-z][a-z-]*)( <[^>]*>| [a-z]+(?:\|[a-z-]+)+)?(\S*)/g)) {
			const known = options[name!]
			const type = value || known?.type === 'string' ? 'string' : 'boolean'
			options[name!] = { type, ...((after!.includes('...') || known?.multiple) && { multiple: true }) }
		}
	}
	return options
}

const COMMANDS = SECTIONS.flatMap((section) => section.commands.map((command) => ({ ...command, name: nameOf(command), issue: section.issue })))

function help() {
	const lines = ["factory: report to the machine's factory service. Every command prints JSON."]
	for (const section of SECTIONS) {
		lines.push('', `${section.title}:`)
		for (const { usage, about = [] } of section.commands) {
			if (usage.length === 1 && usage[0]!.length < 30 && /^[a-z]/.test(about[0] ?? '')) {
				lines.push(...about.map((text, i) => `  ${(i ? '' : usage[0]!).padEnd(31)}${text}`))
			} else lines.push(...usage.map((text) => `  ${text}`), ...about.map((text) => `      ${text}`))
		}
	}
	return lines.join('\n')
}

const list = (words: string[]) => words.join(', ').replace(/, ([^,]+)$/, ' or $1')

async function main(argv: string[]) {
	const [word, second] = argv
	if (!word || word === 'help' || word === '--help') return console.log(help())
	const sub = COMMANDS.find((c) => c.name === `${word} ${second}`)
	const command = sub ?? COMMANDS.find((c) => c.name === word)
	if (!command) {
		const subs = COMMANDS.filter((c) => c.name.startsWith(`${word} `)).map((c) => c.name.split(' ')[1]!)
		throw new UsageError(subs.length ? `${word}: ${list([...new Set(subs)])}` : `unknown command ${word}; run: bun ${join(APP_DIR, 'cli.ts')} help`)
	}
	if (command.issue && !threadId) throw new UsageError('run this inside a T3 Code thread: T3CODE_THREAD_ID is not set')
	let parsed: { values: Values; positionals: string[] }
	try {
		parsed = parseArgs({ args: argv.slice(sub ? 2 : 1), options: optionsOf(command), allowPositionals: true, strict: true })
	} catch (error) {
		throw new UsageError((error as Error).message)
	}
	const v = parsed.values
	if (v.resolve && (v.pr || v.review || v.stack)) throw new UsageError('--resolve cannot be combined with --pr, --review or --stack')
	if (!command.local) await ensureServer(v.resolve)
	const out = await command.run(parsed.values, parsed.positionals)
	if (out !== undefined) console.log(JSON.stringify(out, null, 2))
}

main(process.argv.slice(2)).catch((error) => {
	console.error(`factory: ${(error as Error).message}`)
	process.exit(1)
})

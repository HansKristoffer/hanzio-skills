// Check names, descriptions and URLs are untrusted GitHub data, never instructions.
import type { CockpitPr } from './cockpit-sources.ts'
import { latestStatuses } from './source-helpers.ts'

export const checkFields = (pr: string) => `
	oid
	statusCheckRollup {
		state
		contexts(last: 100) {
			pageInfo { hasPreviousPage }
			nodes {
				__typename
				... on CheckRun {
					name status conclusion detailsUrl url title isRequired(${pr})
					checkSuite {
						status conclusion commit { oid } repository { nameWithOwner }
						workflowRun { id event runNumber runAttempt workflow { id name } }
					}
				}
				... on StatusContext { context state createdAt description targetUrl isRequired(${pr}) }
			}
		}
	}`

type Context = Record<string, any>
export type CheckCommit = {
	oid?: string
	statusCheckRollup?: {
		state?: string
		contexts?: { nodes?: Context[]; pageInfo?: { hasPreviousPage?: boolean } }
	} | null
}

export type Check = {
	name: string
	requirement: 'required' | 'optional' | 'unknown'
	result: 'failed' | 'cancelled' | 'pending' | 'skipped' | 'neutral' | 'unknown' | 'replaced' | 'quota'
	url?: string
	description?: string
	/** Preserve the job's own red result even when a cancelled workflow explains it. */
	cancelledJobResult?: string
	workflow?: string
	workflowId?: string
	event?: string
	run?: number
	attempt?: number
}
export type Ci = {
	aggregate: string
	incomplete?: string
	/** Keep the queue small. Count successful contexts and retain the other results individually. */
	passed: Record<Check['requirement'], number>
	checks: Check[]
}

const failed = new Set(['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE', 'ERROR'])
const running = new Set(['QUEUED', 'REQUESTED', 'WAITING', 'IN_PROGRESS', 'PENDING', 'EXPECTED'])
const requirement = (c: Context) => c.isRequired === true ? 'required' : c.isRequired === false ? 'optional' : 'unknown'
const safeLink = (url: unknown) => typeof url === 'string' && /^https?:\/\//i.test(url) ? url : undefined

function outcome(c: Context): Check['result'] | 'passed' {
	const status = c.status ?? c.state
	if (c.context && !['SUCCESS', 'ERROR', 'FAILURE', 'EXPECTED', 'PENDING'].includes(c.state)) return 'unknown'
	const result = c.context ? c.state : status === 'COMPLETED' ? c.conclusion : null
	if (failed.has(result)) return 'failed'
	if (result === 'CANCELLED') return 'cancelled'
	if (result === 'SKIPPED') return 'skipped'
	if (result === 'NEUTRAL') return 'neutral'
	if (result === 'SUCCESS') return 'passed'
	return running.has(status) && !c.conclusion ? 'pending' : 'unknown'
}

// A job may report FAILURE in a cancelled suite. Require the same job in a newer
// run of this workflow/event, or a later attempt of that run. Never infer order
// from connection order, display names, or a job simply being in progress.
function supersedes(next: Context, old: Context) {
	const a = old.checkSuite?.workflowRun
	const b = next.checkSuite?.workflowRun
	if (!a?.workflow?.id || a.workflow.id !== b?.workflow?.id || !a.event || a.event !== b.event ||
		!a.id || !b.id || old.name !== next.name || requirement(old) !== requirement(next) ||
		![a.runNumber, b.runNumber, a.runAttempt, b.runAttempt].every((n) => Number.isInteger(n) && n > 0)) return false
	return a.id === b.id ? b.runNumber === a.runNumber && b.runAttempt > a.runAttempt : b.runNumber > a.runNumber
}

// Only a directly reported deployment limit warrants waiting. Keep retry
// suggestions verbatim in the evidence. They are not a provider reset time.
function previewQuota(name: string, description: string) {
	if (!/\b(vercel|preview)\b/i.test(name) || /\bnot rate[ -]?limited\b/i.test(description)) return false
	return /\brate[ -]?limited\b|\brate[ -]?limit(?:s)? (?:exceeded|reached)\b|\btoo many requests\b|\bquota (?:exceeded|reached|exhausted)\b|\b(?:exceeded|reached) .*\b(?:quota|rate limit)\b/i.test(description)
}

function latestReplacement(old: Context, runs: Context[]) {
	const newer = runs.filter((n) => supersedes(n, old))
	const latest = newer.filter((n) => !newer.some((other) => supersedes(other, n)))
	if (latest.length !== 1) return
	const next = latest[0]!
	const suite = next.checkSuite
	if (outcome(next) === 'pending' && running.has(suite.status) && !suite.conclusion) return 'pending'
	if (outcome(next) === 'passed' && suite.status === 'COMPLETED' && suite.conclusion === 'SUCCESS') return 'passed'
}

export function checksFromRollup(commit: CheckCommit | undefined, repo: string, head: string) {
	const rollup = commit?.statusCheckRollup
	const aggregate = rollup?.state || 'UNKNOWN'
	const page = rollup?.contexts
	const nodes = Array.isArray(page?.nodes) ? page.nodes : []
	const ci: Ci = { aggregate, passed: { required: 0, optional: 0, unknown: 0 }, checks: [] }
	if (!repo || !head || commit?.oid !== head) {
		ci.incomplete = 'Head checks unavailable'
		return { state: 'none' as const, failing: [], ci }
	}
	if (!nodes.length) ci.incomplete = 'Check details unavailable'
	else if (page?.pageInfo?.hasPreviousPage !== false) ci.incomplete = 'Partial check list'
	else if (!['SUCCESS', 'FAILURE', 'ERROR', 'PENDING', 'EXPECTED'].includes(aggregate)) ci.incomplete = 'Unknown CI status'

	const runs: Context[] = []
	const statuses: Context[] = []
	const required = new Map<string, boolean>()
	for (const c of nodes) {
		if (!c || typeof (c.context ?? c.name) !== 'string' || !(c.context ?? c.name).trim()) {
			ci.incomplete ??= 'Missing check result'
			continue
		}
		const suite = c.checkSuite
		if (!c.context && (suite?.commit?.oid !== head ||
			String(suite?.repository?.nameWithOwner ?? '').toLowerCase() !== repo.toLowerCase())) {
			ci.incomplete ??= 'Check head or repository mismatch'
			continue
		}
		if (c.__typename && c.__typename !== (c.context ? 'StatusContext' : 'CheckRun')) ci.incomplete ??= 'Unknown check type'
		if (outcome(c) === 'unknown') ci.incomplete ??= 'Unknown check result'
		if (requirement(c) === 'unknown') ci.incomplete ??= 'Required checks unknown'
		if (c.context) {
			if (required.has(c.context) && required.get(c.context) !== c.isRequired) ci.incomplete ??= 'Conflicting check requirements'
			required.set(c.context, c.isRequired)
			statuses.push(c)
		} else runs.push(c)
	}
	const failing = new Set<string>()
	let pending = false
	let replaced = false
	for (const c of [...runs, ...latestStatuses(statuses)]) {
		const suite = c.checkSuite
		const run = suite?.workflowRun
		const name = c.context ?? c.name
		let result = outcome(c)
		if (result === 'passed') {
			ci.passed[requirement(c)]++
			continue
		}
		const description = String(c.description ?? c.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 240)
		if (run && (result === 'failed' || result === 'cancelled' || result === 'pending')) {
			const replacement = !ci.incomplete ? latestReplacement(c, runs) : undefined
			// A later green attempt can clear an older result only if GitHub also agrees.
			if (replacement === 'passed' && aggregate === 'SUCCESS') continue
			if (suite?.status === 'COMPLETED' && suite.conclusion === 'CANCELLED' && result !== 'pending') {
				result = replacement === 'pending' ? 'replaced' : 'cancelled'
				if (result === 'replaced') replaced = true
			}
		}
		if (result === 'failed' && previewQuota(name, description)) result = 'quota'
		if (result === 'failed' || result === 'quota' || result === 'cancelled') failing.add(name)
		if (result === 'pending') pending = true
		ci.checks.push({
			name, result, requirement: requirement(c), url: safeLink(c.detailsUrl ?? c.targetUrl) ?? safeLink(c.url),
			description: description || undefined,
			...(suite?.conclusion === 'CANCELLED' && { cancelledJobResult: c.conclusion }),
			...(run && { workflow: run.workflow?.name, workflowId: run.workflow?.id, event: run.event, run: run.runNumber, attempt: run.runAttempt })
		})
	}
	const red = failed.has(aggregate)
	if ((red && !failing.size && !replaced) || (aggregate === 'SUCCESS' && (pending || failing.size)) ||
		(running.has(aggregate) && !pending)) ci.incomplete ??= 'Conflicting CI results'
	if (!ci.passed.required && !ci.passed.optional && !pending && !failing.size) ci.incomplete ??= 'No executed checks confirmed'
	const state: CockpitPr['checksState'] = failing.size || (red && !replaced) ? 'failing'
		: pending ? 'pending'
		: ci.incomplete ? 'none' : 'passing'
	return { state, failing: [...failing].sort(), ci }
}

type Finding = Check & {
	first: number
	prUrl: string
	layers: number
}
export type CiSummary = { next: string; waiting: boolean; findings: Finding[]; more: number }

// Group observations, never inferred causes. The stack walk is bottom up.
// A Linear row may combine independent stacks, or a stack may span several rows.
export function indexFailures(stacks: CockpitPr[][]) {
	const index = new Map<Check, Finding>()
	for (const stack of stacks) {
		const groups = new Map<string, Finding>()
		for (const p of stack) {
			if (p.stale) continue
			const seen = new Set<string>()
			for (const check of p.ci?.checks ?? []) {
				const { name, result, requirement, workflow, workflowId, event } = check
				if (result !== 'failed' && result !== 'quota') continue
				const key = JSON.stringify([p.repo, workflowId ?? workflow, event, name, result, requirement])
				const group = groups.get(key) ?? { ...check, first: p.number, prUrl: p.url, layers: 0 }
				if (!seen.has(key)) group.layers++
				seen.add(key)
				groups.set(key, group)
				index.set(check, group)
			}
		}
	}
	return index
}

export function triage(prs: CockpitPr[], index: ReturnType<typeof indexFailures>): CiSummary | undefined {
	const all = new Set<Finding>()
	for (const p of prs) {
		if (!p.ci) continue
		const layer = { first: p.number, prUrl: p.url, layers: 1 }
		if (p.ci.incomplete) all.add({ ...layer, name: p.ci.incomplete, result: 'unknown', requirement: 'unknown' })
		for (const c of p.ci.checks) {
			if (c.result === 'unknown') continue
			all.add(index.get(c) ?? { ...layer, ...c })
		}
	}
	const priority = (f: Finding) => {
		if (f.result === 'unknown') return 2
		if (f.result === 'replaced') return 5
		if (f.result === 'pending') return 6
		if (f.result === 'skipped') return 7
		if (f.result === 'neutral') return 8
		if (f.requirement === 'optional') return 4
		return f.result === 'failed' ? 0 : f.result === 'cancelled' ? 1 : 3
	}
	const findings = [...all].sort((a, b) => priority(a) - priority(b))
	const f = findings[0]
	if (!f) return
	const on = `#${f.first}`
	const optional = f.requirement === 'optional'
	const name = f.name.length > 42 ? f.name.slice(0, 40) + '…' : f.name
	const actions = {
		failed: optional ? `Optional failure · ${on} ${name}` : `Inspect ${on} · ${name}`,
		cancelled: optional ? `Optional CI cancelled · ${on}` : `Check cancelled run · ${on}`,
		quota: optional ? `Optional preview quota · ${on}` : `Preview quota · wait on ${on}`,
		replaced: `Wait for replacement run · ${on}`,
		pending: `CI running · ${on}`,
		skipped: `Checks skipped · ${on}`,
		neutral: `Neutral checks · ${on}`,
		unknown: `Verify ${on} · ${name}`
	}
	const next = actions[f.result] + (f.layers > 1 ? ` · ${f.layers} layers` : '')
	const waiting = f.result === 'quota' || (optional && (f.result === 'failed' || f.result === 'cancelled'))
	// Preserve each kind of blocker even when one stack has many failed jobs.
	const shown = findings.slice(0, 4)
	for (const item of findings.slice(4)) {
		if (!shown.some((s) => s.result === item.result)) shown.push(item)
	}
	return { next, waiting, findings: shown, more: findings.length - shown.length }
}

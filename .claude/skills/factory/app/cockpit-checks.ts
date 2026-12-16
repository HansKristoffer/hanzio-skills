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
						status conclusion app { id name } commit { oid } repository { nameWithOwner }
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
	result: 'failed' | 'cancelled' | 'pending' | 'skipped' | 'neutral' | 'unknown' | 'replaced' | 'recovered' | 'quota'
	url?: string
	description?: string
	/** Preserve the job's own red result even when a cancelled workflow explains it. */
	cancelledJobResult?: string
	source?: string
	appId?: string
	recoveredBy?: string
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
	// A rerun keeps its original number, even if a higher-numbered run started before it.
	return a.id === b.id ? b.runNumber === a.runNumber && b.runAttempt > a.runAttempt : a.runAttempt === 1 && b.runNumber > a.runNumber
}

// Only a directly reported deployment limit warrants waiting. Keep retry
// suggestions verbatim in the evidence. They are not a provider reset time.
function previewQuota(c: Context, description: string) {
	if (c.checkSuite?.workflowRun) return false
	const provider = /^vercel(?:$|\s*[-:])/i.test(c.context ?? '') || /^vercel$/i.test(c.checkSuite?.app?.name ?? '')
	const deployment = /\b(?:deployment|deployments|deploying|deploy)\b/i.test(description)
	if (!provider && !(deployment && /\b(?:vercel|preview)\b/i.test(c.context ?? c.name))) return false
	if (/\b(?:no|not|never|without)\b/i.test(description)) return false
	return /\brate[ -]?limited\b|\brate[ -]?limits? (?:exceeded|reached)\b|\btoo many requests\b|\bquota (?:exceeded|reached|exhausted)\b|\b(?:exceeded|reached) .*\b(?:quota|rate limit)\b/i.test(description)
}

function latestReplacement(old: Context, runs: Context[]) {
	const newer = runs.filter((n) => supersedes(n, old))
	const latest = newer.filter((n) => !newer.some((other) => supersedes(other, n)))
	if (latest.length !== 1) return
	const next = latest[0]!
	const suite = next.checkSuite
	const result = outcome(next)
	if ((result === 'pending' || result === 'passed') && running.has(suite.status) && !suite.conclusion) return next
	if (result === 'passed' && suite.status === 'COMPLETED' && suite.conclusion === 'SUCCESS') return next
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
		if (!c.context && outcome(c) === 'pending' && (!running.has(suite.status) || suite.conclusion)) {
			ci.incomplete ??= 'Pending check conflicts with suite status'
		}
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
		let recoveredBy: string | undefined
		if (result === 'passed') {
			ci.passed[requirement(c)]++
			continue
		}
		const description = String(c.description ?? c.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 240)
		if (run && (result === 'failed' || result === 'cancelled' || result === 'pending')) {
			const replacement = !ci.incomplete ? latestReplacement(c, runs) : undefined
			// Keep the evidence on a non-green head. An unrelated red or pending
			// job should not send someone back to a check that has already passed.
			if (replacement && outcome(replacement) === 'passed') {
				if (aggregate === 'SUCCESS') {
					if (replacement.checkSuite.conclusion !== 'SUCCESS') ci.incomplete ??= 'Replacement workflow still running'
					continue
				}
				result = 'recovered'
				recoveredBy = safeLink(replacement.detailsUrl) ?? safeLink(replacement.url)
			} else if (suite?.status === 'COMPLETED' && suite.conclusion === 'CANCELLED' && result !== 'pending') {
				result = replacement ? 'replaced' : 'cancelled'
				if (result === 'replaced') replaced = true
			}
		}
		if (result === 'failed' && previewQuota(c, description)) result = 'quota'
		if (result === 'failed' || result === 'quota' || result === 'cancelled') failing.add(name)
		if (result === 'pending') pending = true
		ci.checks.push({
			name, result, requirement: requirement(c), url: safeLink(c.detailsUrl ?? c.targetUrl) ?? safeLink(c.url),
			description: description || undefined, recoveredBy,
			source: c.context ? 'Status' : suite.app?.name ?? 'Check run', appId: suite?.app?.id,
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
	mixedRequirements?: boolean
}
export type CiSummary = { next: string; waiting: boolean; findings: Finding[]; more: number }

// Group observations, never inferred causes. The stack walk is bottom up.
// A Linear row may combine independent stacks, or a stack may span several rows.
export function indexFailures(stacks: CockpitPr[][], parentOf: (p: CockpitPr) => CockpitPr | undefined) {
	const index = new Map<Check, Finding>()
	for (const stack of stacks) {
		// Inherit only from ancestors. A bottom-up walk can include siblings.
		const paths = new Map<CockpitPr, Map<string, Finding>>()
		for (const p of stack) {
			if (p.stale) continue
			const parent = parentOf(p)
			const groups = new Map(parent && paths.get(parent))
			paths.set(p, groups)
			const seen = new Set<string>()
			for (const check of p.ci?.checks ?? []) {
				const { name, result, workflowId, event, source, appId } = check
				if (result !== 'failed' && result !== 'quota') continue
				if (!workflowId && !appId && source !== 'Status') continue
				const key = JSON.stringify([p.repo, source, appId, workflowId, event, name, result])
				const group = groups.get(key) ?? { ...check, first: p.number, prUrl: p.url, layers: 0 }
				if (group.requirement !== check.requirement) group.mixedRequirements = true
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
	// Branch protections can differ across layers. Classify this row by its own checks.
	const nonOptional = new Set<Finding>()
	for (const p of prs) {
		if (!p.ci) continue
		const layer = { first: p.number, prUrl: p.url, layers: 1 }
		if (p.ci.incomplete) all.add({ ...layer, name: p.ci.incomplete, result: 'unknown', requirement: 'unknown' })
		for (const c of p.ci.checks) {
			if (c.result === 'unknown') continue
			const finding = index.get(c) ?? { ...layer, ...c }
			all.add(finding)
			if (c.requirement !== 'optional') nonOptional.add(finding)
		}
	}
	const priority = (f: Finding) => {
		if (f.result === 'unknown') return 2
		if (f.result === 'replaced') return 5
		if (f.result === 'pending') return 6
		if (f.result === 'skipped') return 7
		if (f.result === 'neutral') return 8
		if (f.result === 'recovered') return 9
		if (!nonOptional.has(f)) return 4
		return f.result === 'failed' ? 0 : f.result === 'cancelled' ? 1 : 3
	}
	const findings = [...all].sort((a, b) => priority(a) - priority(b))
	const f = findings[0]
	if (!f) return
	const on = `#${f.first}`
	const optional = !nonOptional.has(f)
	const name = f.name.length > 42 ? f.name.slice(0, 40) + '…' : f.name
	const actions = {
		failed: optional ? `Optional failure · ${on} ${name}` : `Inspect ${on} · ${name}`,
		cancelled: optional ? `Optional CI cancelled · ${on}` : `Check cancelled run · ${on}`,
		quota: optional ? `Optional preview quota · ${on}` : `Preview quota · wait on ${on}`,
		replaced: `Wait for replacement run · ${on}`,
		recovered: `Check passed on rerun · ${on}`,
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
		if (item.layers > 1 || !shown.some((s) => s.result === item.result)) shown.push(item)
	}
	return { next, waiting, findings: shown, more: findings.length - shown.length }
}

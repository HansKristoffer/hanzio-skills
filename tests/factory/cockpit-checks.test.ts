import { expect, test } from 'bun:test'
import { checksFromRollup, indexFailures, triage } from '../../.claude/skills/factory/app/cockpit-checks.ts'
import { parseOpenPrNode } from '../../.claude/skills/factory/app/cockpit-sources.ts'
import { computeMergeReadiness } from '../../.claude/skills/factory/app/cockpit.ts'
import { commitChecks, green, head, job, quota } from './fixtures/ci.ts'

function pr(nodes: unknown[], state = 'FAILURE', hasPreviousPage = false) {
	return parseOpenPrNode({
		repository: { nameWithOwner: 'acme/app' }, number: 31, headRefOid: head, url: 'https://github.com/acme/app/pull/31',
		commits: commitChecks(head, nodes, state, hasPreviousPage), mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED'
	}, null, [])
}
const ready = (p: ReturnType<typeof pr>) => computeMergeReadiness(p, { hasOpenStackParent: false, requireReviewToMerge: true }).readiness
const summary = (p: ReturnType<typeof pr>) => triage([p], indexFailures([[p]], () => undefined))!
const cancelled = { ...job(3, 'CANCELLED'), conclusion: 'FAILURE' }

test('a red aggregate in a cancelled suite can wait for a verified replacement, in either order', () => {
	for (const newer of [job(4, null), job(3, null, 'ci', 2)]) {
		for (const nodes of [[cancelled, newer], [newer, cancelled]]) {
			const p = pr(nodes)
			expect(p.checksState).toBe('pending')
			expect(p.failingChecks).toEqual([])
			expect(summary(p).next).toBe('Wait for replacement run · #31')
			expect(summary(p).findings[0]).toMatchObject({ result: 'replaced', cancelledJobResult: 'FAILURE', url: cancelled.detailsUrl })
			expect(ready(p)).toBe('blocked')
		}
	}
})

test('same names, old jobs, incomplete evidence and other events cannot establish replacement', () => {
	const next = job(4, null)
	const suite = next.checkSuite
	for (const other of [
		job(1, null), job(3, null), job(9, null, 'another'), { ...next, name: 'Lint' },
		{ ...next, checkSuite: { ...suite, workflowRun: { ...suite.workflowRun, event: 'push' } } },
		{ ...next, checkSuite: { ...suite, workflowRun: { ...suite.workflowRun, runAttempt: null } } },
		{ ...next, checkSuite: { ...suite, commit: { oid: 'old' } } },
		{ ...next, checkSuite: { ...suite, repository: { nameWithOwner: 'elsewhere/app' } } }
	]) {
		const p = pr([cancelled, other])
		expect(p.checksState).toBe('failing')
		expect(p.ci?.checks[0]?.result).toBe('cancelled')
		expect(ready(p)).toBe('blocked')
	}
	expect(pr([cancelled, next], 'FAILURE', true).checksState).toBe('failing')
	expect(pr([job(3, 'CANCELLED')]).checksState).toBe('failing')
})

test('pending, skipped and same-name successes cannot clear an independent failure', () => {
	for (const other of [job(1, null), job(4, null), job(5, 'SUCCESS', 'other'), job(5, 'SKIPPED')]) {
		const p = pr([other, job(3, 'FAILURE')])
		expect(p.failingChecks).toEqual(['Test'])
		expect(summary(p).next).toBe('Inspect #31 · Test')
		expect(ready(p)).toBe('blocked')
	}
	const p = pr([cancelled, job(4, null), job(9, 'FAILURE', 'other')])
	expect(summary(p).findings.map((c) => c.result)).toEqual(['failed', 'replaced', 'pending'])
})

test('quota needs explicit evidence, preserves provider text and never invents a cooldown', () => {
	const p = pr([quota])
	expect(summary(p).next).toBe('Preview quota · wait on #31')
	expect(summary(p).findings[0]).toMatchObject({ result: 'quota', url: quota.targetUrl, description: quota.description, requirement: 'required' })
	expect(JSON.stringify(summary(p))).not.toContain('60 minutes')
	for (const description of [undefined, 'Deployment failed', 'Retry in 5 minutes', 'Build failed. No deployment quota exceeded.']) {
		expect(summary(pr([{ ...quota, description }])).findings[0]?.result).toBe('failed')
	}
	const optional = pr([{ ...quota, isRequired: false }])
	expect(summary(optional).next).toContain('Optional')
	expect(ready(optional)).toBe('blocked')
	expect(summary(pr([{ ...job(3, 'FAILURE'), isRequired: false }])).next).toContain('Optional failure')
	const mixed = summary(pr([quota, job(1, 'FAILURE')]))
	expect(mixed.next).toBe('Inspect #31 · Test')
	expect(mixed.findings.map((c) => c.result)).toEqual(['failed', 'quota'])
})

test('no merge on incomplete, malformed, contradictory or unknown evidence, even for an approved head', () => {
	for (const p of [
		pr([], 'SUCCESS'), pr([green], 'SUCCESS', true), pr([null, green], 'SUCCESS'), pr([green], 'FAILURE'),
		pr([green], 'PENDING'), pr([green], 'OTHER'), pr([{ ...green, conclusion: '' }], 'SUCCESS'),
		pr([{ ...green, isRequired: null }], 'SUCCESS'), pr([job(1, 'FAILURE')], 'SUCCESS')
	]) {
		expect(p.ci?.incomplete).toBeTruthy()
		expect(ready(p)).toBe('blocked')
	}
	expect(checksFromRollup(undefined, 'acme/app', head).ci.incomplete).toBeTruthy()
	expect(ready(pr([green], 'SUCCESS'))).toBe('ready')
	for (const isRequired of [true, undefined]) {
		expect(ready({ ...pr([{ ...job(1, null), isRequired }], 'PENDING'), mergeStateStatus: 'UNSTABLE' })).toBe('blocked')
	}
})

test('a green draft with skipped E2E jobs records exactly what did not run', () => {
	const skipped = ['App E2E', 'Admin E2E'].map((name) => ({ ...green, name, conclusion: 'SKIPPED' }))
	const draft = { ...pr([green, ...skipped], 'SUCCESS'), isDraft: true }
	expect(draft.ci?.checks.map((c) => [c.name, c.result])).toEqual([['App E2E', 'skipped'], ['Admin E2E', 'skipped']])
	expect(summary(draft).next).toContain('skipped')
	expect(ready(draft)).toBe('blocked')
	expect(ready(pr(skipped, 'SUCCESS'))).toBe('blocked')
})

test('only an unambiguous later success with a green aggregate clears an older run', () => {
	for (const old of [job(3, 'FAILURE'), cancelled, job(3, null)]) {
		expect(ready(pr([old, job(4, 'SUCCESS')], 'SUCCESS'))).toBe('ready')
		expect(ready(pr([old, job(4, 'SUCCESS')]))).toBe('blocked')
		expect(ready(pr([old, job(4, 'SUCCESS', 'other')], 'SUCCESS'))).toBe('blocked')
		expect(ready(pr([old, job(4, 'SUCCESS'), job(4, 'FAILURE')], 'SUCCESS'))).toBe('blocked')
	}
})

test('commit status ties do not turn green and an older pending status cannot mask a quota', () => {
	const current = { ...quota, createdAt: '2026-12-15T10:00:00Z' }
	const earlier = { ...quota, state: 'PENDING', createdAt: '2026-12-15T09:00:00Z' }
	expect(summary(pr([current, earlier])).findings.map((c) => c.result)).toEqual(['quota'])
	expect(ready(pr([current, { ...current, state: 'SUCCESS' }], 'SUCCESS'))).toBe('blocked')
})

test('rate limiting inside a test is not a deployment quota', () => {
	for (const name of ['Preview E2E', 'Vercel integration tests']) {
		const p = pr([{ ...job(3, 'FAILURE'), name, title: 'Too many requests from the payment API during deployment' }])
		expect(summary(p).next).toBe('Inspect #31 · ' + name)
	}
	expect(summary(pr([{ ...quota, description: 'Team deployment quota exceeded. Retry in 60 minutes.' }])).findings[0]?.result).toBe('quota')
})

test('verified successes leave only the current blocker actionable, without allowing an unexplained red aggregate', () => {
	const success = job(4, 'SUCCESS')
	const pending = { ...job(5, null), name: 'Lint', isRequired: false }
	for (const old of [job(3, 'FAILURE'), cancelled]) {
		const p = pr([old, success, quota])
		expect(summary(p).next).toBe('Preview quota · wait on #31')
		expect(ready(p)).toBe('blocked')
		const waiting = pr([old, success, pending], 'PENDING')
		expect(summary(waiting).next).toBe('CI running · #31')
		expect(ready({ ...waiting, mergeStateStatus: 'UNSTABLE' })).toBe('blocked')
		expect(ready(pr([old, success], 'FAILURE'))).toBe('blocked')
		expect(summary(pr([old, { ...success, name: 'Other' }, quota])).next).not.toContain('Preview quota')
	}
})

test('stack counts survive the compact cutoff and different branch requirements', () => {
	const first = pr([...Array.from({ length: 5 }, (_, i) => ({ ...job(3, 'FAILURE'), name: 'Unit ' + i })), job(3, 'FAILURE')])
	const second = { ...pr([{ ...job(4, 'FAILURE'), isRequired: false }]), number: 32 }
	const stack = [first, second]
	const index = indexFailures([stack], (p) => p === second ? first : undefined)
	expect(triage(stack, index)?.findings).toContainEqual(expect.objectContaining({ name: 'Test', first: 31, layers: 2 }))
	expect(triage([second], index)?.waiting).toBe(true)
})

test('a blocked PR with only optional work running does not claim required checks are running', () => {
	const p = { ...pr([{ ...job(1, null), isRequired: false }], 'PENDING'), mergeStateStatus: 'BLOCKED' }
	const info = computeMergeReadiness(p, { hasOpenStackParent: false, requireReviewToMerge: true })
	expect(info.readiness).toBe('blocked')
	expect(info.blockedReason).not.toBe('Required checks running')
})

test('a higher run number cannot date a different run relative to a rerun', () => {
	const old = job(41, 'CANCELLED', 'ci', 2)
	for (const nodes of [[old, job(42, null)], [job(42, null), old]]) {
		expect(pr(nodes).checksState).toBe('failing')
	}
	expect(pr([old, job(41, null, 'ci', 3)]).checksState).toBe('pending')
})

test('terminal suites cannot authorize an optional pending merge', () => {
	const pending = { ...job(3, null), isRequired: false }
	for (const conclusion of ['CANCELLED', 'FAILURE', 'SUCCESS']) {
		const p = pr([{ ...pending, checkSuite: job(3, conclusion).checkSuite }], 'PENDING')
		expect(ready({ ...p, mergeStateStatus: 'UNSTABLE' })).toBe('blocked')
		expect(summary(p).next).toContain('Verify')
	}
	expect(ready({ ...pr([pending], 'PENDING'), mergeStateStatus: 'UNSTABLE' })).toBe('ready')
})

test('identical status and check names from independent providers keep all evidence', () => {
	const checks = ['one', 'two'].map((id) => ({
		...job(1, 'FAILURE'), detailsUrl: 'https://example.com/' + id,
		checkSuite: { ...job(1, 'FAILURE').checkSuite, workflowRun: null, app: { id } }
	}))
	const p = pr([...checks, { ...quota, context: 'Test', description: 'failed' }])
	expect(summary(p).findings.map((f) => f.url)).toEqual([...checks.map((c) => c.detailsUrl), quota.targetUrl])
})

test('a passed job stays recovered while its replacement workflow runs another job', () => {
	const lint = { ...job(4, null), name: 'Lint' }
	const passed = { ...job(4, 'SUCCESS'), checkSuite: lint.checkSuite }
	const p = pr([cancelled, passed, lint], 'PENDING')
	expect(p.checksState).toBe('pending')
	expect(summary(p).findings).toContainEqual(expect.objectContaining({ result: 'recovered', recoveredBy: passed.detailsUrl }))
	expect(ready(pr([cancelled, passed], 'SUCCESS'))).toBe('blocked')
})

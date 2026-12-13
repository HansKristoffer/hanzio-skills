#!/usr/bin/env bun
// bun check-stack.ts main 101 102 < reads.json
// Compare a complete set of host reads with independently fetched origin refs.
import { execFileSync, spawnSync } from 'node:child_process'

type Check = {
	name?: string
	context?: string
	status?: string
	conclusion?: string
	state?: string
	placeholder?: boolean
	headSha?: string
}

// pull_request_read with checks, or gh pr view with statusCheckRollup.
type Pull = {
	number: number
	state: string
	isDraft: boolean
	headBranch?: string
	headRefName?: string
	headSha?: string
	headRefOid?: string
	baseBranch?: string
	baseRefName?: string
	baseSha?: string
	baseRefOid?: string
	mergeability?: string
	mergeable?: string
	mergeStateStatus?: string
	behindBy?: number
	isCrossRepository?: boolean
	checks?: { incomplete?: boolean; failed: string[]; pending: number; passed: number }
	checkRuns?: Check[]
	statusCheckRollup?: Check[]
}

function checks(pr: Pull, head: string | undefined) {
	const runs = pr.checkRuns ?? pr.statusCheckRollup
	const issues = new Set<string>()
	const summary = pr.checks
	if (summary?.incomplete || !Array.isArray(runs) || !runs.length) issues.add('checks unknown')
	for (const name of summary?.failed ?? []) issues.add('failed ' + name)
	if (summary?.pending) issues.add(`pending ${summary.pending}`)
	let passed = 0
	for (const run of Array.isArray(runs) ? runs : []) {
		const name = run.name || run.context || '?'
		if (run.headSha && run.headSha !== head) issues.add('stale ' + name)
		const state = (run.placeholder ? 'unknown' : run.conclusion || run.state || run.status || 'unknown').toLowerCase()
		if (state === 'success') passed++
		else if (['pending', 'queued', 'in_progress', 'waiting', 'requested'].includes(state)) issues.add('pending ' + name)
		else if (['failure', 'error', 'failed', 'timed_out'].includes(state)) issues.add('failed ' + name)
		else issues.add(state + ' ' + name)
	}
	if (summary && summary.passed > passed) issues.add('incomplete check list')
	return { passed, issues: [...issues] }
}

function report(base: string, numbers: number[], reads: Pull[]) {
	const refs = execFileSync('git', ['for-each-ref', '--format=%(refname:strip=3) %(objectname)', 'refs/remotes/origin/'], { encoding: 'utf8' })
	const tips = new Map(refs.trim().split('\n').map((line) => line.split(' ') as [string, string]))
	let parent: string | undefined = base
	let clean = true
	for (const number of numbers) {
		const matches = reads.filter((pr) => pr.number === number)
		const pr = matches[0]
		if (!pr || matches.length !== 1) {
			console.log(JSON.stringify({ number, issues: [pr ? 'duplicate PR reads' : 'missing PR read'] }))
			clean = false
			parent = undefined
			continue
		}
		const branch = pr.headBranch ?? pr.headRefName
		const head = pr.headSha ?? pr.headRefOid
		const currentHead = branch && tips.get(branch)
		const baseBranch = pr.baseBranch ?? pr.baseRefName
		const baseSha = baseBranch && tips.get(baseBranch)
		const readBase = pr.baseSha ?? pr.baseRefOid
		const mergeability = (pr.mergeability ?? pr.mergeable ?? 'unknown').toLowerCase()
		const { passed, issues } = checks(pr, head)
		if (pr.state?.toLowerCase() !== 'open' || pr.isDraft !== false) issues.push('not open and ready')
		if (!currentHead || currentHead !== head || pr.isCrossRepository) issues.push('stale or unknown head')
		if (branch === baseBranch) issues.push('head and base name the same branch')
		if (!parent || !baseSha || baseBranch !== parent || (readBase && readBase !== baseSha)) issues.push('stale or wrong base')
		if (mergeability !== 'mergeable') issues.push('merge ' + mergeability)
		if (pr.mergeStateStatus === 'DIRTY') issues.push('merge conflicting')
		if (pr.mergeStateStatus === 'BEHIND' || (pr.behindBy ?? 0) > 0) issues.push('behind current base')
		if (parent && parent !== base && baseSha && currentHead && spawnSync('git', ['merge-base', '--is-ancestor', baseSha, currentHead]).status !== 0) {
			issues.push('current parent missing from head')
		}
		console.log(JSON.stringify({ number, branch, head, currentHead, baseBranch, baseSha, expectedBase: parent, mergeability, passed, issues }))
		if (issues.length) clean = false
		parent = branch
	}
	return clean
}

try {
	const [base, ...ids] = process.argv.slice(2)
	const numbers = ids.map(Number)
	if (!base || !numbers.length || new Set(numbers).size !== numbers.length || numbers.some((n) => !Number.isSafeInteger(n) || n < 1)) {
		throw Error('usage: bun check-stack.ts <base> <bottom-pr> ... <top-pr> < reads.json')
	}
	const reads = JSON.parse(await Bun.stdin.text())
	if (!Array.isArray(reads) || reads.some((pr) => !numbers.includes(pr?.number))) throw Error('expected a JSON array of reads for the named PRs')
	process.exitCode = report(base, numbers, reads) ? 0 : 1
} catch (error) {
	console.error('Stack unverified:', (error as Error).message)
	process.exitCode = 2
}

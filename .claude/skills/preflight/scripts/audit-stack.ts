#!/usr/bin/env bun
// bun audit-stack.ts [--require-ready] [--require-up-to-date] <base-branch> <bottom-pr> [<pr> ...] < reads.json
// Verify every open PR layer (including drafts by default) against freshly fetched origin refs:
// head match, base chain, parent ancestry, local unpushed commits, mergeability, live CI runs,
// unresolved threads and body hygiene.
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

type Thread = {
	isResolved?: boolean
}

type ThreadConnection = {
	nodes?: Thread[]
	pageInfo?: { hasNextPage?: boolean }
}

type Pull = {
	number: number
	state: string
	isDraft?: boolean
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
	body?: string
	closingIssuesReferences?: unknown[] | { nodes?: unknown[] }
	unresolvedThreads?: number
	unresolvedThreadsTruncated?: boolean
	reviewThreads?: Thread[] | ThreadConnection
	checks?: { incomplete?: boolean; failed: string[]; pending: number; passed: number }
	checkRuns?: Check[]
	statusCheckRollup?: Check[]
}

function stripFencedCode(markdown: string): string {
	const out: string[] = []
	let fence = ''
	for (const line of markdown.split(/\r?\n/)) {
		const trimmed = line.trimStart()
		const match = trimmed.match(/^(`{3,}|~{3,})/)
		if (fence) {
			if (match && match[1]![0] === fence[0] && match[1]!.length >= fence.length && trimmed.slice(match[1]!.length).trim() === '') {
				fence = ''
			}
			continue
		}
		if (match) {
			fence = match[1]!
			continue
		}
		out.push(line)
	}
	return out.join('\n')
}

function stripNonProse(markdown: string): string {
	return stripFencedCode(markdown)
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/(`+)[\s\S]*?\1/g, '')
}

const nonIssuePrefixes = new Set([
	'AES', 'AMD', 'API', 'ARM', 'AWS', 'BIP', 'CLI', 'CORS', 'CSS', 'CVE', 'CWE', 'DNS',
	'EC', 'EIP', 'GCP', 'HTML', 'HTTP', 'HTTPS', 'IEEE', 'ISO', 'JWT', 'OAUTH', 'OIDC',
	'OWASP', 'PEP', 'PR', 'PSR', 'RFC', 'RSA', 'SAML', 'SDK', 'SHA', 'SOC', 'SQL', 'SSL',
	'TCP', 'TLS', 'UDP', 'UTF', 'WCAG', 'X86',
])

function hasClosingKeyword(body: string): boolean {
	const prose = stripNonProse(body)
	const verb = '(?:\\*{1,2}|_{1,2})?(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:\\*{1,2}|_{1,2})?'
	if (
		new RegExp(
			`\\b${verb}:?\\s+(?:(?:[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+)?#\\d+|https?:\\/\\/github\\.com\\/[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+\\/issues\\/\\d+|https?:\\/\\/linear\\.app\\/[^\\s)]+\\/issue\\/[A-Z][A-Z0-9]{1,9}-\\d+[^\\s)]*)`,
			'i',
		).test(prose)
	) {
		return true
	}
	const keyPattern = new RegExp(
		`\\b(?:\\*{1,2}|_{1,2})?(?:[Cc]lose[sd]?|[Ff]ix(?:e[sd])?|[Rr]esolve[sd]?|CLOSE[SD]?|FIX(?:E[SD])?|RESOLVE[SD]?)(?:\\*{1,2}|_{1,2})?:?\\s+\\[?([A-Z][A-Z0-9]{1,9})-\\d+\\]?\\b`,
		'g',
	)
	for (const match of prose.matchAll(keyPattern)) {
		if (!nonIssuePrefixes.has(match[1]!)) return true
	}
	return false
}

function hasClosingIssueRefs(refs: Pull['closingIssuesReferences']): boolean {
	if (Array.isArray(refs)) return refs.length > 0
	if (refs && Array.isArray(refs.nodes)) return refs.nodes.length > 0
	return false
}

function hasStackReference(body: string, layerNumbers: number[], self: number): boolean {
	const prose = stripNonProse(body)
	if (/\/stack\/\d+/i.test(prose)) return true
	for (const num of layerNumbers) {
		if (num === self) continue
		if (new RegExp(`(?<![A-Za-z0-9])#${num}\\b`).test(prose)) return true
		if (new RegExp(`\\/pull\\/${num}(?:\\b|[^0-9])`).test(prose)) return true
	}
	return false
}

function inspectThreads(pr: Pull): { count: number | null; incomplete: boolean } {
	if (typeof pr.unresolvedThreads === 'number' && Number.isFinite(pr.unresolvedThreads)) {
		return { count: pr.unresolvedThreads, incomplete: pr.unresolvedThreadsTruncated === true }
	}
	if (Array.isArray(pr.reviewThreads)) {
		return { count: pr.reviewThreads.filter((thread) => thread?.isResolved === false).length, incomplete: false }
	}
	if (pr.reviewThreads && Array.isArray(pr.reviewThreads.nodes)) {
		return {
			count: pr.reviewThreads.nodes.filter((thread) => thread?.isResolved === false).length,
			incomplete: pr.reviewThreads.pageInfo?.hasNextPage === true,
		}
	}
	return { count: null, incomplete: false }
}

function inspectChecks(pr: Pull, head: string | undefined) {
	const runs = pr.checkRuns ?? pr.statusCheckRollup
	const issues = new Set<string>()
	const passedNames: string[] = []
	const skipped: string[] = []
	const summary = pr.checks
	if (summary?.incomplete || !Array.isArray(runs) || !runs.length) issues.add('checks unknown')
	for (const name of summary?.failed ?? []) issues.add('failed ' + name)
	if (summary?.pending) issues.add(`pending ${summary.pending}`)

	let passed = 0
	for (const run of Array.isArray(runs) ? runs : []) {
		const name = run.name || run.context || '?'
		if (run.headSha && head && run.headSha !== head) {
			issues.add('stale ' + name)
			continue
		}
		const state = (run.placeholder ? 'unknown' : run.conclusion || run.state || run.status || 'unknown').toLowerCase()
		if (state === 'success') {
			passed++
			passedNames.push(name)
		} else if (['pending', 'queued', 'in_progress', 'waiting', 'requested'].includes(state)) issues.add('pending ' + name)
		else if (['failure', 'error', 'failed', 'timed_out', 'startup_failure'].includes(state)) issues.add('failed ' + name)
		else if (state === 'skipped') skipped.push(name)
		else issues.add(state + ' ' + name)
	}
	if (summary && summary.passed > passed) issues.add('incomplete check list')
	if (passed === 0 && issues.size === 0) issues.add('no passing checks')
	return { passed, passedNames, skipped, issues }
}

function loadRefMap(prefix: string, stripComponents: number): Map<string, string> {
	const refs = execFileSync('git', ['for-each-ref', `--format=%(refname:strip=${stripComponents}) %(objectname)`, prefix], {
		encoding: 'utf8',
	})
	return new Map(
		refs
			.trim()
			.split('\n')
			.filter(Boolean)
			.map((line) => line.split(' ') as [string, string]),
	)
}

function audit(rawBase: string, numbers: number[], reads: Pull[], requireReady: boolean, requireUpToDate: boolean) {
	const base = rawBase.replace(/^(?:refs\/remotes\/)?origin\//, '')
	const tips = loadRefMap('refs/remotes/origin/', 3)
	const localHeads = loadRefMap('refs/heads/', 2)

	let parent: string | undefined = base
	let clean = true
	const isStack = numbers.length > 1

	for (let index = 0; index < numbers.length; index++) {
		const number = numbers[index]!
		const isTop = index === numbers.length - 1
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
		const currentHead = branch ? tips.get(branch) : undefined
		const localHead = branch ? localHeads.get(branch) : undefined
		const baseBranch = pr.baseBranch ?? pr.baseRefName
		const baseSha = baseBranch ? tips.get(baseBranch) : undefined
		const readBase = pr.baseSha ?? pr.baseRefOid
		const mergeability = (pr.mergeability ?? pr.mergeable ?? 'unknown').toLowerCase()
		const mergeState = (pr.mergeStateStatus ?? '').toLowerCase()
		const behindBase = mergeState === 'behind' || (pr.behindBy ?? 0) > 0
		const isDraft = typeof pr.isDraft === 'boolean' ? pr.isDraft : null
		const threads = inspectThreads(pr)
		const { passed, passedNames, skipped, issues } = inspectChecks(pr, head)

		if (pr.state?.toLowerCase() !== 'open') issues.add('not open')
		if (requireReady && isDraft !== false) issues.add(isDraft === true ? 'still draft' : 'draft state unknown')
		if (pr.isCrossRepository) {
			issues.add('cross-repository head')
		} else if (!currentHead || !head || currentHead !== head) {
			issues.add('stale or unknown head')
		}
		if (branch && baseBranch && branch === baseBranch) issues.add('head and base name the same branch')
		if (!parent || !baseSha || baseBranch !== parent || (readBase && readBase !== baseSha)) {
			issues.add('stale or wrong base')
		}
		if (mergeability !== 'mergeable') issues.add('merge ' + mergeability)
		if (mergeState === 'dirty') issues.add('merge conflicting')
		if (requireUpToDate && behindBase) issues.add('behind current base')
		if (
			parent &&
			parent !== base &&
			baseSha &&
			currentHead &&
			spawnSync('git', ['merge-base', '--is-ancestor', baseSha, currentHead]).status !== 0
		) {
			issues.add('current parent missing from head')
		}
		if (!pr.isCrossRepository && currentHead && localHead && localHead !== currentHead) {
			const ahead = spawnSync('git', ['rev-list', '--count', `${currentHead}..${localHead}`], { encoding: 'utf8' })
			if (ahead.status === 0 && Number(ahead.stdout.trim()) > 0) {
				issues.add('local branch has unpushed commits')
			}
		}

		if (threads.count === null) {
			issues.add('review threads unknown')
		} else {
			if (threads.incomplete) issues.add('review threads incomplete')
			if (threads.count > 0) issues.add(`unresolved threads (${threads.count})`)
		}

		if (typeof pr.body !== 'string') {
			issues.add('PR body unknown')
		} else if (!pr.body.trim()) {
			issues.add('empty PR body')
		} else if (isStack) {
			if (!isTop && hasClosingKeyword(pr.body)) {
				issues.add('closing keyword on non-top layer')
			}
			if (!hasStackReference(pr.body, numbers, number)) {
				issues.add('missing stack reference in body')
			}
		}
		if (isStack && !isTop && hasClosingIssueRefs(pr.closingIssuesReferences)) {
			issues.add('closing keyword on non-top layer')
		}

		const issueList = [...issues]
		console.log(
			JSON.stringify({
				number,
				isDraft,
				branch,
				head,
				currentHead,
				baseBranch,
				baseSha,
				expectedBase: parent,
				mergeability,
				behindBase,
				behindBy: pr.behindBy ?? null,
				passed,
				passedNames,
				skipped,
				unresolvedThreads: threads.count,
				issues: issueList,
			}),
		)
		if (issueList.length) clean = false
		parent = branch
	}
	return clean
}

try {
	const args = process.argv.slice(2)
	let requireReady = false
	let requireUpToDate = false
	while (args[0]?.startsWith('--')) {
		const flag = args.shift()
		if (flag === '--require-ready') requireReady = true
		else if (flag === '--require-up-to-date') requireUpToDate = true
		else throw Error(`unknown option: ${flag}`)
	}
	const [base, ...ids] = args
	const numbers = ids.map(Number)
	if (
		!base ||
		!numbers.length ||
		new Set(numbers).size !== numbers.length ||
		numbers.some((n) => !Number.isSafeInteger(n) || n < 1)
	) {
		throw Error(
			'usage: bun audit-stack.ts [--require-ready] [--require-up-to-date] <base-branch> <bottom-pr> [<pr> ...] < reads.json',
		)
	}
	const reads = JSON.parse(await Bun.stdin.text())
	if (!Array.isArray(reads) || reads.some((pr) => !numbers.includes(pr?.number))) {
		throw Error('expected a JSON array of reads for the named PRs')
	}
	process.exitCode = audit(base, numbers, reads, requireReady, requireUpToDate) ? 0 : 1
} catch (error) {
	console.error('Stack unverified:', (error as Error).message)
	process.exitCode = 2
}

import { afterAll, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = join(import.meta.dir, '../../.claude/skills/preflight/scripts/audit-stack.ts')
const root = mkdtempSync(join(tmpdir(), 'preflight-audit-stack-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const gitEnv = {
	...process.env,
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_AUTHOR_NAME: 'test',
	GIT_AUTHOR_EMAIL: 'test@example.com',
	GIT_COMMITTER_NAME: 'test',
	GIT_COMMITTER_EMAIL: 'test@example.com',
}

function git(cwd: string, ...args: string[]) {
	return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim()
}

// Create bare origin, clone "other" (author) and "work" (auditor with stale local main).
const originDir = join(root, 'origin.git')
const otherDir = join(root, 'other')
const workDir = join(root, 'work')
mkdirSync(otherDir, { recursive: true })
git(root, 'init', '-q', '--bare', originDir)
git(otherDir, 'init', '-q', '-b', 'main')
writeFileSync(join(otherDir, 'base.ts'), 'export const v = 1\n')
writeFileSync(join(otherDir, 'to-delete.ts'), 'gone\n')
writeFileSync(join(otherDir, 'old name.ts'), 'moved\n')
git(otherDir, 'add', '.')
git(otherDir, 'commit', '-qm', 'initial')
git(otherDir, 'remote', 'add', 'origin', originDir)
git(otherDir, 'push', '-q', '-u', 'origin', 'main')
git(root, '--git-dir=' + originDir, 'symbolic-ref', 'HEAD', 'refs/heads/main')

git(root, 'clone', '-q', originDir, workDir)

// Advance origin/main in otherDir so workDir's local main is behind origin/main.
writeFileSync(join(otherDir, 'upstream.ts'), 'export const u = 1\n')
git(otherDir, 'add', 'upstream.ts')
git(otherDir, 'commit', '-qm', 'upstream main advance')
git(otherDir, 'push', '-q', 'origin', 'main')
const mainTip = git(otherDir, 'rev-parse', 'HEAD')

function pushLayer(name: string, mutate: () => void) {
	git(otherDir, 'switch', '-qc', name)
	mutate()
	git(otherDir, 'add', '-A')
	git(otherDir, 'commit', '-qm', name)
	git(otherDir, 'push', '-q', 'origin', name)
	return git(otherDir, 'rev-parse', 'HEAD')
}

const sha1 = pushLayer('layer-1', () => {
	git(otherDir, 'rm', '-q', 'to-delete.ts')
	git(otherDir, 'mv', 'old name.ts', 'new name.ts')
})
const sha2 = pushLayer('layer-2', () => {
	writeFileSync(join(otherDir, 'layer2.ts'), 'export const l2 = 2\n')
})
const sha3 = pushLayer('layer-3', () => {
	writeFileSync(join(otherDir, 'layer3.ts'), 'export const l3 = 3\n')
})

git(workDir, 'fetch', '-q', 'origin')

const stackHeader = (cur: number) =>
	`**Stack (${cur - 10} of 3, [stack #9](https://github.com/acme/app/stack/9)):**\n1. #11\n2. #12\n3. #13\n\nLayer details.`

const baseGreen = {
	state: 'open',
	isDraft: true,
	mergeability: 'mergeable',
	unresolvedThreads: 0,
	checks: { passed: 2, failed: [], pending: 0 },
	checkRuns: [
		{ name: 'Typecheck', status: 'success' },
		{ name: 'Unit Tests', status: 'success' },
	],
}

const pr11 = { ...baseGreen, number: 11, baseBranch: 'main', headBranch: 'layer-1', headSha: sha1, body: stackHeader(11) }
const pr12 = { ...baseGreen, number: 12, baseBranch: 'layer-1', headBranch: 'layer-2', headSha: sha2, body: stackHeader(12) }
const pr13 = {
	...baseGreen,
	number: 13,
	baseBranch: 'layer-2',
	headBranch: 'layer-3',
	headSha: sha3,
	body: `${stackHeader(13)}\n\nCloses ENG-123`,
}

function runAudit(args: string[], reads: unknown) {
	const result = Bun.spawnSync(['bun', script, ...args], {
		cwd: workDir,
		stdin: Buffer.from(JSON.stringify(reads)),
	})
	const stdout = result.stdout.toString().trim()
	const rows = stdout ? stdout.split('\n').map((line) => JSON.parse(line)) : []
	return { code: result.exitCode, rows, stderr: result.stderr.toString().trim() }
}

test('passes a clean draft stack against freshly fetched origin and normalizes origin/ prefix', () => {
	const res = runAudit(['main', '11', '12', '13'], [pr13, pr11, pr12])
	expect(res.code).toBe(0)
	expect(res.rows).toHaveLength(3)
	expect(res.rows[0]).toMatchObject({
		number: 11,
		isDraft: true,
		baseSha: mainTip,
		head: sha1,
		passed: 2,
		passedNames: ['Typecheck', 'Unit Tests'],
		issues: [],
	})
	expect(res.rows[1]).toMatchObject({ number: 12, isDraft: true, baseSha: sha1, head: sha2, passed: 2, issues: [] })
	expect(res.rows[2]).toMatchObject({ number: 13, isDraft: true, baseSha: sha2, head: sha3, passed: 2, issues: [] })

	expect(runAudit(['origin/main', '11', '12', '13'], [pr11, pr12, pr13]).code).toBe(0)
	expect(runAudit(['refs/remotes/origin/main', '11'], [pr11]).code).toBe(0)
})

test('--require-ready rejects draft PRs and unknown draft state', () => {
	const res = runAudit(['--require-ready', 'main', '11'], [pr11])
	expect(res.code).toBe(1)
	expect(res.rows[0].issues).toContain('still draft')

	const unknownDraft = runAudit(['--require-ready', 'main', '11'], [{ ...pr11, isDraft: undefined }])
	expect(unknownDraft.code).toBe(1)
	expect(unknownDraft.rows[0].issues).toContain('draft state unknown')
})

test('reports behindBase without blocking draft readiness unless --require-up-to-date is passed', () => {
	const behindPr = { ...pr11, behindBy: 3, mergeStateStatus: 'BEHIND' }
	const defaultRes = runAudit(['main', '11'], [behindPr])
	expect(defaultRes.code).toBe(0)
	expect(defaultRes.rows[0]).toMatchObject({ behindBase: true, behindBy: 3, issues: [] })

	const strictRes = runAudit(['--require-up-to-date', 'main', '11'], [behindPr])
	expect(strictRes.code).toBe(1)
	expect(strictRes.rows[0].issues).toContain('behind current base')
})

test('catches red intermediate layer even when the top PR is completely green', () => {
	const redMiddle = {
		...pr12,
		checks: { passed: 1, failed: ['Typecheck'], pending: 0 },
		checkRuns: [
			{ name: 'Typecheck', status: 'failure', headSha: sha2 },
			{ name: 'Unit Tests', status: 'success', headSha: sha2 },
		],
	}
	const res = runAudit(['main', '11', '12', '13'], [pr11, redMiddle, pr13])
	expect(res.code).toBe(1)
	expect(res.rows[0].issues).toEqual([])
	expect(res.rows[1].issues).toEqual(['failed Typecheck'])
	expect(res.rows[2].issues).toEqual([])
})

test('handles skipped, neutral and stale check runs accurately', () => {
	const partialSkip = {
		...pr11,
		checks: { passed: 1, failed: [], pending: 0 },
		checkRuns: [
			{ name: 'Unit Tests', conclusion: 'SUCCESS' },
			{ name: 'Mobile E2E', conclusion: 'SKIPPED' },
		],
	}
	const ok = runAudit(['main', '11'], [partialSkip])
	expect(ok.code).toBe(0)
	expect(ok.rows[0].skipped).toEqual(['Mobile E2E'])

	const allSkipped = {
		...pr11,
		checks: { passed: 0, failed: [], pending: 0 },
		checkRuns: [{ name: 'Mobile E2E', conclusion: 'SKIPPED' }],
	}
	expect(runAudit(['main', '11'], [allSkipped]).rows[0].issues).toContain('no passing checks')

	const neutralCheck = {
		...pr11,
		checks: { passed: 1, failed: [], pending: 0 },
		checkRuns: [
			{ name: 'Unit Tests', conclusion: 'SUCCESS' },
			{ name: 'Policy Gate', conclusion: 'NEUTRAL' },
		],
	}
	const neutralRes = runAudit(['main', '11'], [neutralCheck])
	expect(neutralRes.code).toBe(1)
	expect(neutralRes.rows[0].issues).toContain('neutral Policy Gate')

	const stalePass = {
		...pr11,
		checks: { passed: 1, failed: [], pending: 0 },
		checkRuns: [{ name: 'Unit Tests', status: 'success', headSha: mainTip }],
	}
	const staleRes = runAudit(['main', '11'], [stalePass])
	expect(staleRes.code).toBe(1)
	expect(staleRes.rows[0].passed).toBe(0)
	expect(staleRes.rows[0].issues).toContain('stale Unit Tests')
})

test('fails closed on missing body/threads, truncated T3 counts and GraphQL pagination overflow', () => {
	const missingBoth = runAudit(['main', '11'], [{ ...pr11, unresolvedThreads: undefined, body: undefined }])
	expect(missingBoth.code).toBe(1)
	expect(missingBoth.rows[0].issues).toContain('review threads unknown')
	expect(missingBoth.rows[0].issues).toContain('PR body unknown')

	const truncatedZero = runAudit(['main', '11'], [{ ...pr11, unresolvedThreads: 0, unresolvedThreadsTruncated: true }])
	expect(truncatedZero.code).toBe(1)
	expect(truncatedZero.rows[0].issues).toContain('review threads incomplete')

	const completeZero = runAudit(['main', '11'], [{ ...pr11, unresolvedThreads: 0, unresolvedThreadsTruncated: false }])
	expect(completeZero.code).toBe(0)

	const truncatedThreads = runAudit(
		['main', '11'],
		[
			{
				...pr11,
				unresolvedThreads: undefined,
				reviewThreads: { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: true } },
			},
		],
	)
	expect(truncatedThreads.code).toBe(1)
	expect(truncatedThreads.rows[0].issues).toContain('review threads incomplete')

	const withCount = runAudit(['main', '11'], [{ ...pr11, unresolvedThreads: 2 }])
	expect(withCount.code).toBe(1)
	expect(withCount.rows[0].issues).toContain('unresolved threads (2)')

	const withNodes = runAudit(
		['main', '11'],
		[{ ...pr11, unresolvedThreads: undefined, reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }] } }],
	)
	expect(withNodes.code).toBe(1)
	expect(withNodes.rows[0].unresolvedThreads).toBe(1)
	expect(withNodes.rows[0].issues).toContain('unresolved threads (1)')
})

test('flags unpushed commits on local lower stack branches without false-alarming on behind local refs', () => {
	// Local layer-2 strictly behind origin/layer-2 (at sha1) is not an unpushed local fix.
	git(workDir, 'branch', 'layer-2', sha1)
	try {
		expect(runAudit(['main', '11', '12', '13'], [pr11, pr12, pr13]).code).toBe(0)
	} finally {
		git(workDir, 'branch', '-D', 'layer-2')
	}

	// Local layer-2 ahead of origin/layer-2 (at sha3) IS an unpushed local commit.
	git(workDir, 'branch', 'layer-2', sha3)
	try {
		const res = runAudit(['main', '11', '12', '13'], [pr11, pr12, pr13])
		expect(res.code).toBe(1)
		expect(res.rows[1].issues).toContain('local branch has unpushed commits')
	} finally {
		git(workDir, 'branch', '-D', 'layer-2')
	}
})

test('checks stack body hygiene accurately across URLs, HTML comments, code spans and standards names', () => {
	for (const closingBody of [
		`${stackHeader(11)}\n\nCloses #50`,
		`${stackHeader(11)}\n\n**Closes** #50`,
		`${stackHeader(11)}\n\nFixes [ENG-123](https://linear.app/x)`,
		`${stackHeader(11)}\n\nFixes V2-123`,
		`${stackHeader(11)}\n\nCloses https://github.com/acme/app/issues/50`,
		`${stackHeader(11)}\n\nFixes https://linear.app/acme/issue/ENG-42/slug`,
	]) {
		const res = runAudit(['main', '11', '12'], [{ ...pr11, body: closingBody }, pr12])
		expect(res.code).toBe(1)
		expect(res.rows[0].issues).toContain('closing keyword on non-top layer')
	}

	const gqlClosing = runAudit(
		['main', '11', '12'],
		[{ ...pr11, closingIssuesReferences: { nodes: [{ number: 50 }] } }, pr12],
	)
	expect(gqlClosing.code).toBe(1)
	expect(gqlClosing.rows[0].issues).toContain('closing keyword on non-top layer')

	const safeBody = [
		stackHeader(11),
		'Fixes UTF-8, CVE-2026, SOC-2, PR-12, ARM-64 and WCAG-2 checks.',
		'<!-- Closes #50 Fixes ENG-123 -->',
		'Ignore ``Closes #50`` and `Fixes ENG-123`.',
		'```md',
		'Closes #50',
		'Fixes ENG-123',
		'```',
	].join('\n')
	expect(runAudit(['main', '11', '12'], [{ ...pr11, body: safeBody }, pr12]).code).toBe(0)

	const urlStackRef = runAudit(
		['main', '11', '12'],
		[{ ...pr11, body: 'Part 1; follow-up in https://github.com/acme/app/pull/12' }, pr12],
	)
	expect(urlStackRef.code).toBe(0)

	const commentedStackRef = runAudit(
		['main', '11', '12'],
		[{ ...pr11, body: 'Standalone description.\n<!-- #12 -->' }, pr12],
	)
	expect(commentedStackRef.code).toBe(1)
	expect(commentedStackRef.rows[0].issues).toContain('missing stack reference in body')

	const emptyBody = runAudit(['main', '11'], [{ ...pr11, body: '   ' }])
	expect(emptyBody.code).toBe(1)
	expect(emptyBody.rows[0].issues).toContain('empty PR body')

	expect(runAudit(['main', '11'], [{ ...pr11, body: 'Fixes ENG-123 cleanly.' }]).code).toBe(0)
})

test('deduplicates merge conflict issues, accepts gh pr view shape and catches moved parent', () => {
	const conflictPr = {
		...pr11,
		mergeability: undefined,
		mergeable: 'CONFLICTING',
		mergeStateStatus: 'DIRTY',
	}
	const conflictRes = runAudit(['main', '11'], [conflictPr])
	expect(conflictRes.code).toBe(1)
	expect(conflictRes.rows[0].issues.filter((i: string) => i === 'merge conflicting')).toHaveLength(1)

	const ghShape = {
		number: 12,
		state: 'OPEN',
		isDraft: true,
		headRefName: 'layer-2',
		headRefOid: sha2,
		baseRefName: 'layer-1',
		baseRefOid: sha1,
		mergeable: 'MERGEABLE',
		unresolvedThreads: 0,
		body: stackHeader(12),
		statusCheckRollup: [{ name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }],
	}
	expect(runAudit(['main', '11', '12'], [pr11, ghShape]).code).toBe(0)

	git(workDir, 'update-ref', 'refs/remotes/origin/layer-1', sha3)
	try {
		const res = runAudit(['main', '11', '12'], [pr11, ghShape])
		expect(res.code).toBe(1)
		expect(res.rows[0].issues).toContain('stale or unknown head')
		expect(res.rows[1].issues).toContain('stale or wrong base')
		expect(res.rows[1].issues).toContain('current parent missing from head')
	} finally {
		git(workDir, 'update-ref', 'refs/remotes/origin/layer-1', sha1)
	}
})

test('rejects invalid input with exit code 2', () => {
	expect(runAudit(['main', '11'], { not: 'an-array' }).code).toBe(2)
	expect(runAudit(['main', '11'], [pr11, pr12]).code).toBe(2)
	expect(runAudit(['main', '11', '11'], [pr11]).code).toBe(2)
	expect(runAudit(['--unknown-flag', 'main', '11'], [pr11]).code).toBe(2)
})

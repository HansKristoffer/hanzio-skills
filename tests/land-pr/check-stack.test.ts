import { afterAll, expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, scratchRepo, tempDir } from '../factory/fixtures/harness.ts'

const dir = tempDir()
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const { work, other } = scratchRepo(dir)
const script = join(import.meta.dir, '../../.claude/skills/land-pr/scripts/check-stack.ts')

function layer(name: string) {
	git(other, 'switch', '-qc', name)
	writeFileSync(join(other, name), name)
	git(other, 'add', name)
	git(other, 'commit', '-qm', name)
	git(other, 'push', '-q', 'origin', name)
	return git(other, 'rev-parse', 'HEAD')
}

const root = git(other, 'rev-parse', 'HEAD')
const first = layer('feature')
const second = layer('consumer')
git(work, 'fetch', '-q', 'origin')

const green = {
	state: 'open', isDraft: false, mergeability: 'mergeable',
	checks: { passed: 1, failed: [], pending: 0 }, checkRuns: [{ name: 'preview', status: 'success' }]
}
const bottom = { ...green, number: 11, baseBranch: 'main', headBranch: 'feature', headSha: first }
const top = { ...green, number: 12, baseBranch: 'feature', headBranch: 'consumer', headSha: second }

function check(...reads: unknown[]) {
	const result = Bun.spawnSync(['bun', script, 'main', '11', '12'], { cwd: work, stdin: Buffer.from(JSON.stringify(reads)) })
	return { code: result.exitCode, rows: result.stdout.toString().trim().split('\n').map((line) => JSON.parse(line)) }
}

test('reads every layer against its fetched parent even when local main is stale', () => {
	const result = check(top, bottom)
	expect(result.code).toBe(0)
	expect(result.rows[0]).toMatchObject({ number: 11, head: first, baseSha: root, passed: 1, issues: [] })
	expect(result.rows[1]).toMatchObject({ number: 12, head: second, baseSha: first, passed: 1, issues: [] })
})

test('a green tip cannot hide conflicts, failed previews or a missing lower layer', () => {
	const result = check({ ...bottom, mergeability: 'conflicting', checks: { failed: ['preview'], passed: 0, pending: 0 },
		checkRuns: [{ name: 'preview', status: 'failure' }] }, top)
	expect(result.code).toBe(1)
	expect(result.rows[0].issues).toEqual(['failed preview', 'merge conflicting'])
	expect(result.rows[1].issues).toEqual([])
	expect(check(top).rows[0].issues).toContain('missing PR read')
})

test('never counts stale, partial or pending results as a complete pass', () => {
	for (const change of [
		{ headSha: root }, { behindBy: 1 }, { checks: { ...green.checks, incomplete: true } }, { checkRuns: [] },
		{ checkRuns: [{ name: 'preview', status: 'success', placeholder: true }] },
		{ checkRuns: [{ name: 'preview', status: 'success', headSha: root }] },
		{ checkRuns: [{ name: 'preview', status: 'pending' }] }, { mergeability: 'unknown' }
	]) expect(check({ ...bottom, ...change }, top).code).toBe(1)
	expect(check(bottom, { ...top, baseBranch: 'main' }).code).toBe(1)
})

test('accepts GitHub rollups and invalidates a changed parent even with the same child head', () => {
	const read = {
		number: 12, state: 'OPEN', isDraft: false, headRefName: 'consumer', headRefOid: second,
		baseRefName: 'feature', baseRefOid: first, mergeable: 'MERGEABLE',
		statusCheckRollup: [{ name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }, { context: 'preview', state: 'SUCCESS' }]
	}
	expect(check(bottom, read).code).toBe(0)
	expect(check(bottom, { ...read, baseRefOid: root }).code).toBe(1)
	git(work, 'update-ref', 'refs/remotes/origin/feature', second)
	try {
		const result = check(bottom, read)
		expect(result.rows[0].issues).toContain('stale or unknown head')
		expect(result.rows[1].issues).toContain('stale or wrong base')
	} finally {
		git(work, 'update-ref', 'refs/remotes/origin/feature', first)
	}
})

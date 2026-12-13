import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkSkills } from '../../scripts/check-skills.ts'

let repo: string
let dir: string
const row = '| [demo](.claude/skills/demo/SKILL.md) | Run a demo |'
function entry(fields: string) {
	writeFileSync(join(dir, 'SKILL.md'), `---\nname: demo\n${fields}\n---\n\n# Demo\n`)
}

beforeEach(() => {
	repo = mkdtempSync(join(tmpdir(), 'skill-test-'))
	dir = join(repo, '.claude/skills/demo')
	mkdirSync(dir, { recursive: true })
	writeFileSync(join(repo, 'README.md'), row)
	entry('description: Run a demo')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

test('uses the same YAML grammar as Agentgate for colon-space in descriptions', () => {
	entry('description: Before coding: plan the change')
	expect(checkSkills(repo)).toEqual([expect.stringContaining('invalid frontmatter')])
	entry('description: >-\n  Before coding: plan the change\nmetadata:\n  author: Test')
	expect(checkSkills(repo)).toEqual([])
})

test('rejects invalid metadata, duplicate rows and tests in the installed copy', () => {
	entry('description: false\neffort: low')
	writeFileSync(join(repo, 'README.md'), row + '\n' + row)
	writeFileSync(join(dir, 'demo.test.sh'), '')
	expect(checkSkills(repo)).toEqual(expect.arrayContaining([
		expect.stringContaining('description'), expect.stringContaining('effort'),
		expect.stringContaining('one table row'), expect.stringContaining('tests/demo/'),
	]))
})

test('counts binary files and base64 padding separately for every file', () => {
	const size = 3.75 * 1024 * 1024
	const md = Bun.file(join(dir, 'SKILL.md')).size
	const remaining = (size / 4 - Math.ceil(md / 3)) * 3
	const asset = join(dir, 'image.webp')
	writeFileSync(asset, '')
	truncateSync(asset, remaining - 1)
	expect(checkSkills(repo)).toEqual([])
	writeFileSync(join(dir, 'other.webp'), 'x')
	expect(checkSkills(repo)).toEqual([expect.stringContaining('sync limit')])
})

test('checks links inside a standalone install and ignores code examples', () => {
	writeFileSync(join(dir, 'guide.md'), [
		'[Local](SKILL.md#demo)', '[Missing](typo.md)', '[Outside](../../../README.md)',
		'```md', '[Example](show.md)', '```',
	].join('\n'))
	expect(checkSkills(repo)).toEqual([expect.stringContaining('typo.md'), expect.stringContaining('leaves demo')])
})

test('allows a linked checkout, rejects links inside a bundle and reports malformed URLs', () => {
	const checkout = join(repo, 'checkout')
	symlinkSync(repo, checkout, 'dir')
	symlinkSync(join(repo, 'README.md'), join(dir, 'external.md'))
	writeFileSync(join(dir, 'guide.md'), '[Local](SKILL.md) [Bad](file%ZZ.md)')
	// Directory enumeration order varies by filesystem.
	expect(checkSkills(checkout).sort()).toEqual([
		expect.stringContaining('external.md:Agentgate cannot sync'),
		expect.stringContaining('guide.md:1: invalid URL encoding in file%ZZ.md'),
	])
})

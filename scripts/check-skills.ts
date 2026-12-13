// Run with bun scripts/check-skills.ts. Match Agentgate's YAML reader and per-file base64 padding.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'

const maxEncodedBytes = 3.75 * 1024 * 1024
const textFiles = new Set(['.md', '.sh', '.py', '.sql', '.ts', '.js', '.mjs', '.html', '.yaml', '.yml', '.json'])

function checkEntry(path: string, report: (message: string) => void) {
	const match = readFileSync(path, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
	if (!match) return report('expected YAML frontmatter between --- lines')
	let fields
	try {
		fields = Bun.YAML.parse(match[1]!)
	} catch (error) {
		return report(`invalid frontmatter: ${error}`)
	}
	if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return report('expected a YAML mapping')
	const name = basename(dirname(path))
	if (!('name' in fields) || fields.name !== name) report(`name must be ${name}`)
	if (!('description' in fields) || typeof fields.description !== 'string' || !fields.description.trim()) {
		report('description must be a nonempty string')
	} else if ([...fields.description.trim()].length > 1024) {
		report('description exceeds 1024 characters')
	}
	if ('effort' in fields) report('omit effort to preserve the session setting')
}

function* files(dir: string): Generator<string> {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === 'node_modules' || entry.name === '__pycache__') continue
		const path = join(dir, entry.name)
		if (entry.isDirectory()) yield* files(path)
		else yield path
	}
}

function checkText(path: string, inside: string, report: (message: string) => void) {
	const markdown = extname(path) === '.md'
	let fence = ''
	for (const [index, line] of readFileSync(path, 'utf8').split('\n').entries()) {
		if (line.replaceAll('`—`', '').includes('—')) report(`${index + 1}: em dash`)
		if (!markdown) continue
		const delimiter = line.trimStart().match(/^`{3,}|^~{3,}/)?.[0]
		if (fence) {
			if (delimiter?.startsWith(fence) && line.trim() === delimiter) fence = ''
			continue
		}
		if (delimiter) {
			fence = delimiter
			continue
		}
		const prose = line.replace(/`[^`]*`/g, '')
		for (const [, target] of prose.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
			if (!target || /^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target)) continue
			let dest
			try {
				dest = resolve(dirname(path), decodeURIComponent(target.split('#')[0]!))
			} catch {
				report(`${index + 1}: invalid URL encoding in ${target}`)
				continue
			}
			if (!existsSync(dest)) {
				report(`${index + 1}: link ${target} does not resolve`)
				continue
			}
			const real = realpathSync(dest)
			if (real !== inside && !real.startsWith(inside + sep)) report(`${index + 1}: link ${target} leaves ${basename(inside)}`)
		}
	}
}

export function checkSkills(checkout: string) {
	const root = realpathSync(checkout)
	const problems: string[] = []
	const at = (path: string) => (message: string) => { problems.push(`${relative(root, path)}:${message}`) }
	const skills = join(root, '.claude/skills')
	const readme = join(root, 'README.md')
	const rows = readFileSync(readme, 'utf8').split('\n').filter(line => line.startsWith('|'))
	for (const entry of readdirSync(skills, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue
		const dir = join(skills, entry.name)
		const skill = join(dir, 'SKILL.md')
		if (!existsSync(skill) || lstatSync(skill).isDirectory()) at(dir)('missing SKILL.md')
		const link = `[${entry.name}](.claude/skills/${entry.name}/SKILL.md)`
		if (rows.filter(line => line.split('|')[1]?.trim() === link).length !== 1) {
			at(readme)(`expected one table row for ${link}`)
		}
		let encoded = 0
		for (const path of files(dir)) {
			const file = lstatSync(path)
			if (!file.isFile()) {
				at(path)('Agentgate cannot sync links or special files')
				continue
			}
			if (path === skill) checkEntry(path, at(path))
			encoded += 4 * Math.ceil(file.size / 3)
			if (/\.test\.(sh|ts)$/.test(path)) at(path)(`move this test to tests/${entry.name}/`)
			if (textFiles.has(extname(path))) checkText(path, dir, at(path))
		}
		if (encoded > maxEncodedBytes) at(dir)(`Agentgate sync limit exceeded (${encoded} > ${maxEncodedBytes} encoded bytes)`)
	}
	for (const file of readdirSync(root)) {
		if (file.endsWith('.md')) checkText(join(root, file), root, at(join(root, file)))
	}
	return problems
}

if (import.meta.main) {
	const problems = checkSkills(resolve(import.meta.dir, '..'))
	for (const problem of problems) console.error(problem)
	if (problems.length) process.exitCode = 1
}

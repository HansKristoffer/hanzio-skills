// Compare two versions of the reviewer guide on real changes with known problems. See README.md.
//
//   bun tests/review/replay.ts prepare <dir>   shuffled, anonymous reports per case in <dir>/judge
//   bun tests/review/replay.ts score <dir> [a+b ...]
//                                              recall, precision and a paired test per version,
//                                              and what versions a and b find together
//
// <dir> stays outside the repository: known.json, out/<case>.<version>.<run>.json and judge/.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type Known = { id: string, what: string, where: string, severity: string }
type Finding = { kind?: string, blocking?: boolean, path?: string, line?: number, claim?: string, example?: string, evidence?: string, alsoAffects?: string[], fix?: string }
type Match = { known: string, report: number, match: 'same' | 'partial' | 'noted' | 'none' }
type Ruling = { report: number, finding: number, ruling: 'real' | 'weak' | 'false' }
export type Judged = { known: Known[], reports: string[], matches: Match[], rulings: Ruling[] }

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

// The judge sees neither the version nor the reviewer. The order depends only on the file name.
export function anonymise(files: { name: string, report: { findings?: Finding[], notChecked?: string[] } }[]) {
	const order = [...files].sort((a, b) => hash(a.name).localeCompare(hash(b.name)))
	return {
		order: order.map(file => file.name),
		reports: order.map(({ report }, index) => ({
			report: index,
			findings: (report.findings ?? []).flatMap((finding, i) => ['praise', 'thought'].includes(finding.kind ?? '') ? [] : [{
				i, kind: finding.kind, blocking: !!finding.blocking, at: `${finding.path}:${finding.line}`,
				claim: finding.claim, example: finding.example, evidence: finding.evidence,
				alsoAffects: finding.alsoAffects ?? [], fix: finding.fix,
			}]),
			notChecked: report.notChecked ?? [],
		})),
	}
}

export function score(cases: Record<string, Judged>) {
	const found = new Map<string, Map<string, boolean>>()
	const totals: Record<string, { known: number, found: number, blockers: number, blockersFound: number, real: number, weak: number, false: number, reviews: number }> = {}
	const versionOf = (file: string) => file.split('.')[1]
	for (const [name, { known, reports, matches, rulings }] of Object.entries(cases)) {
		assert.equal(matches.length, known.length * reports.length, `${name}: one match per known problem and report`)
		reports.forEach((file, report) => {
			const total = totals[versionOf(file)] ??= { known: 0, found: 0, blockers: 0, blockersFound: 0, real: 0, weak: 0, false: 0, reviews: 0 }
			const hits = found.get(file) ?? new Map<string, boolean>()
			found.set(file, hits)
			total.reviews++
			for (const problem of known) {
				const match = matches.find(m => m.report === report && m.known === problem.id)
				assert(match, `${name}: no match for ${problem.id} in report ${report}`)
				const hit = match.match === 'same', blocker = problem.severity === 'blocker'
				hits.set(problem.id, hit)
				total.known++
				total.found += +hit
				total.blockers += +blocker
				total.blockersFound += +(hit && blocker)
			}
			for (const { ruling } of rulings.filter(r => r.report === report)) total[ruling]++
		})
	}
	const versions = Object.keys(totals).sort()
	return {
		versions: Object.fromEntries(versions.map(version => {
			const t = totals[version], good = t.found + t.real
			return [version, { ...t, recall: t.found / t.known, precision: good + t.false ? good / (good + t.false) : null, falsePerReview: t.false / t.reviews }]
		})),
		pairs: versions.flatMap((from, i) => versions.slice(i + 1).map(to => {
			let gained = 0, lost = 0
			for (const [file, before] of found) {
				if (versionOf(file) !== from) continue
				const [name, , ...run] = file.split('.')
				const after = found.get([name, to, ...run].join('.'))
				if (after) for (const [id, hit] of before) {
					gained += +(!hit && !!after.get(id))
					lost += +(hit && !after.get(id))
				}
			}
			return { from, to, gained, lost, p: signTest(gained, lost) }
		})),
	}
}

// What several versions find together, on the cases where each of them ran.
export function team(cases: Record<string, Judged>, versions: string[]) {
	const total = { cases: 0, known: 0, found: 0, blockers: 0, blockersFound: 0, false: 0 }
	for (const { known, reports, matches, rulings } of Object.values(cases)) {
		const members = versions.map(version => reports.flatMap((file, i) => file.split('.')[1] === version ? [i] : []))
		if (members.some(own => !own.length)) continue
		const own = new Set(members.flat())
		const found = new Set(matches.filter(m => own.has(m.report) && m.match === 'same').map(m => m.known))
		const blockers = known.filter(problem => problem.severity === 'blocker')
		total.cases++
		total.known += known.length
		total.found += found.size
		total.blockers += blockers.length
		total.blockersFound += blockers.filter(problem => found.has(problem.id)).length
		total.false += rulings.filter(r => own.has(r.report) && r.ruling === 'false').length
	}
	return total
}

// Chance of at least this many gains if both versions were equally good. Ties are left out.
export function signTest(gained: number, lost: number) {
	const n = gained + lost
	let ways = 1, sum = 0
	for (let k = 0; k <= n; k++) {
		if (k >= gained) sum += ways
		ways = ways * (n - k) / (k + 1)
	}
	return sum / 2 ** n
}

if (import.meta.main) {
	const [command, dir, ...teams] = process.argv.slice(2)
	assert(dir && ['prepare', 'score'].includes(command), 'Usage: bun tests/review/replay.ts prepare|score <dir> [a+b ...]')
	const known: Record<string, Known[]> = read(join(dir, 'known.json'))
	const judge = join(dir, 'judge')
	if (command === 'prepare') {
		mkdirSync(judge, { recursive: true })
		const files = readdirSync(join(dir, 'out')).filter(file => file.endsWith('.json')).map(file => file.slice(0, -5))
		for (const name of Object.keys(known)) {
			const own = files.filter(file => file.split('.')[0] === name)
			if (!own.length) continue
			const { order, reports } = anonymise(own.map(file => ({ name: file, report: read(join(dir, 'out', `${file}.json`)) })))
			writeFileSync(join(judge, `${name}.in.json`), JSON.stringify({ case: name, known: known[name], reports }, null, 1))
			writeFileSync(join(judge, `${name}.order.json`), JSON.stringify(order))
			console.log(`${name}: ${known[name].length} known problems, ${own.length} reports`)
		}
	} else {
		const names = readdirSync(judge).filter(file => file.endsWith('.out.json')).map(file => file.slice(0, -9))
		assert(names.length, `No judgements in ${judge}`)
		const cases: Record<string, Judged> = Object.fromEntries(names.map(name => [name, {
			known: known[name], reports: read(join(judge, `${name}.order.json`)), ...read(join(judge, `${name}.out.json`)),
		}]))
		console.log(JSON.stringify({ ...score(cases), teams: Object.fromEntries(teams.map(name => [name, team(cases, name.split('+'))])) }, null, 2))
	}
}

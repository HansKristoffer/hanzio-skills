import { expect, test } from 'bun:test'
import { anonymise, score, signTest, team, type Judged } from './replay'

const known = [
	{ id: 'lost', what: 'A retry saves twice', where: 'save.ts:9', severity: 'blocker' },
	{ id: 'stale', what: 'The list keeps old rows', where: 'list.ts:4', severity: 'minor' },
]

test('the judge cannot tell which version wrote a report', () => {
	const finding = { kind: 'issue', blocking: true, path: 'save.ts', line: 9, claim: 'Saves twice' }
	const files = ['orders.new.1', 'orders.old.1'].map(name => ({ name, report: { reviewer: name, findings: [{ kind: 'praise' }, finding] } }))
	const { order, reports } = anonymise(files)
	expect(anonymise([...files].reverse()).order).toEqual(order)
	expect(JSON.stringify(reports)).not.toMatch(/new|old/)
	expect(reports[0].findings.map(f => f.i)).toEqual([1])
})

test('scores each version and pairs runs of the same case', () => {
	const judged: Judged = {
		known, reports: ['orders.old.1', 'orders.new.1'],
		matches: [
			{ known: 'lost', report: 0, match: 'partial' }, { known: 'stale', report: 0, match: 'none' },
			{ known: 'lost', report: 1, match: 'same' }, { known: 'stale', report: 1, match: 'none' },
		],
		rulings: [{ report: 0, finding: 0, ruling: 'false' }, { report: 1, finding: 3, ruling: 'real' }],
	}
	const result = score({ orders: judged })
	expect(result.versions.old).toMatchObject({ recall: 0, precision: 0, blockersFound: 0, falsePerReview: 1 })
	expect(result.versions.new).toMatchObject({ recall: 0.5, precision: 1, blockersFound: 1, falsePerReview: 0 })
	expect(result.pairs).toEqual([{ from: 'new', to: 'old', gained: 0, lost: 1, p: 1 }])
	expect(() => score({ orders: { ...judged, matches: judged.matches.slice(1) } })).toThrow('one match per known problem')
})

test('a team counts a problem once and skips cases where a member did not run', () => {
	const judged: Judged = {
		known, reports: ['orders.fast.1', 'orders.deep.1'],
		matches: [
			{ known: 'lost', report: 0, match: 'same' }, { known: 'stale', report: 0, match: 'none' },
			{ known: 'lost', report: 1, match: 'same' }, { known: 'stale', report: 1, match: 'same' },
		],
		rulings: [{ report: 0, finding: 0, ruling: 'false' }],
	}
	const alone: Judged = { known, reports: ['menu.fast.1'], matches: judged.matches.slice(0, 2), rulings: [] }
	expect(team({ orders: judged, menu: alone }, ['fast', 'deep'])).toEqual({ cases: 1, known: 2, found: 2, blockers: 1, blockersFound: 1, false: 1 })
	expect(team({ orders: judged, menu: alone }, ['fast'])).toMatchObject({ cases: 2, found: 2, known: 4 })
})

test('a few gains prove little and a clear majority proves more', () => {
	expect(signTest(0, 0)).toBe(1)
	expect(signTest(3, 1)).toBeCloseTo(5 / 16)
	expect(signTest(9, 1)).toBeCloseTo(11 / 1024)
})

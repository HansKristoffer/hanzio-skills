import { expect, test } from 'bun:test'
import { score } from './score'

test('scores distinct causes, repeated reports and noise on clean changes', () => {
	const good = { change: ['quiet', 'retry'], control: [], history: ['head', 'range'] }
	const noisy = { change: ['retry', 'retry'], control: ['false'], history: ['false'] }
	expect(score([good, noisy])).toEqual({
		runs: 2, tp: 5, fp: 2, fn: 3, duplicates: 1,
		precision: 5 / 7, recall: 5 / 8, cleanControls: 1, distinctResults: 2,
	})
	expect(score([good, { ...good, change: ['retry', 'quiet'] }]).distinctResults).toBe(1)
})

test('silence has zero recall and incomplete results cannot pass as clean', () => {
	const none = { change: [], control: [], history: [] }
	expect(score([none])).toMatchObject({ precision: null, recall: 0 })
	expect(() => score([])).toThrow()
	expect(() => score([{ change: [], history: [] }])).toThrow()
	expect(() => score([{ ...none, control: ['head'] }])).toThrow()
})

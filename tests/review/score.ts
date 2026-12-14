// Score a human's blind classification of the reports. See README.md.
import assert from 'node:assert/strict'

const expected: Record<string, string[]> = {
	change: ['quiet', 'retry'],
	control: [],
	history: ['range', 'head'],
}

export function score(runs: unknown) {
	assert(Array.isArray(runs) && runs.length, 'Expected one or more complete runs')
	let tp = 0, fp = 0, fn = 0, duplicates = 0, clean = 0
	const signatures = new Set<string>()
	for (const run of runs) {
		assert(run && typeof run === 'object', 'Expected a run')
		assert.deepEqual(Object.keys(run).sort(), Object.keys(expected).sort(), 'Expected change, control and history')
		const signature: string[] = []
		for (const [name, causes] of Object.entries(expected)) {
			const reported = run[name]
			assert(Array.isArray(reported), `Missing results for ${name}`)
			const missing = new Set<string>(causes)
			for (const id of reported) {
				assert(id === 'false' || causes.includes(id), `Unknown finding for ${name}: ${id}`)
				if (id === 'false') fp++
				else if (missing.delete(id)) tp++
				else duplicates++
				signature.push(`${name}/${id}`)
			}
			fn += missing.size
		}
		if (run.control.length === 0) clean++
		signatures.add(signature.sort().join(','))
	}
	return {
		runs: runs.length, tp, fp, fn, duplicates,
		precision: tp + fp ? tp / (tp + fp) : null,
		recall: tp / (tp + fn),
		cleanControls: clean,
		distinctResults: signatures.size,
	}
}

if (import.meta.main) {
	const file = process.argv[2]
	assert(file, 'Provide a JSON file of labelled runs')
	console.log(JSON.stringify(score(await Bun.file(file).json()), null, 2))
}

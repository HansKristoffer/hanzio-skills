import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { git, scratchRepo, setup, type Harness } from './fixtures/harness.ts'
import { parseConfig } from '../../.claude/skills/factory/app/git.ts'
import { defaults, resolve, stageFallbacks, stageTarget, validate } from '../../.claude/skills/factory/app/settings.ts'

describe('resolve', () => {
	test('a layer that sets a stage target replaces its options and leaves other stages alone', () => {
		const { settings, sources } = resolve({
			global: { stages: { plan: { provider: 'codex', model: 'gpt-6-astra', options: { reasoningEffort: 'max' } } } },
			repo: { stages: { review: { provider: 'claudeAgent', model: 'claude-opus-5-5' } } }
		})
		expect(settings.stages.review).toEqual({ provider: 'claudeAgent', model: 'claude-opus-5-5' })
		expect(settings.stages.plan.options).toEqual({ reasoningEffort: 'max' })
		expect(settings.stages.research).toEqual(defaults.stages.research)
		expect(sources['stages.review']).toBe('repo')
		expect(sources['stages.plan']).toBe('global')
		expect(sources['stages.research']).toBe('default')
	})

	test('implement runs on the orchestrator target unless it has its own', () => {
		const { settings } = resolve({ file: { orchestrator: { provider: 'codex', model: 'gpt-6-luna' } } })
		expect(settings.stages.implement).toEqual({ provider: 'codex', model: 'gpt-6-luna' })
		expect(resolve({}).settings.stages.implement).toEqual(defaults.orchestrator)
	})

	test('a note replaces by itself and keeps the target', () => {
		const { settings, sources } = resolve({
			global: { stages: { review: { note: 'Global note' } } },
			file: { stages: { review: { note: 'File note' } } }
		})
		expect(settings.stages.review.note).toBe('File note')
		expect(settings.stages.review.model).toBe('gpt-6-astra')
		expect(sources['stages.review.note']).toBe('file')
	})

	test('the later layer wins: repo over file over global', () => {
		const { settings, sources } = resolve({ global: { reviewRounds: 1 }, file: { reviewRounds: 3 }, repo: { reviewRounds: 0 } })
		expect(settings.reviewRounds).toBe(0)
		expect(sources.reviewRounds).toBe('repo')
	})
})

describe('validate', () => {
	const refused = (value: unknown) => {
		try {
			validate(value)
		} catch (error) {
			return (error as Error).message
		}
		return null
	}

	test('names the path of the bad key', () => {
		expect(refused({ stages: { reviw: {} } })).toBe('stages.reviw: unknown key')
		expect(refused({ colour: 'blue' })).toBe('colour: unknown key')
		expect(refused({ stages: { review: { model: 'x' } } })).toBe('stages.review: provider and model must be given together')
		expect(refused({ reviewRounds: -1 })).toBe('reviewRounds: must be a whole number from 0 to 5')
		expect(refused({ planApproval: 'sometimes' })).toBe('planApproval: must be one of auto, always, never')
		expect(refused({ stages: { land: { model: 'x' } } })).toBe('stages.land.model: unknown key')
		expect(refused({ orchestrator: { provider: 'a', model: 'b', options: { effort: 3 } } })).toBe(
			'orchestrator.options.effort: must be text or true/false'
		)
	})

	test('accepts a full layer', () => {
		expect(refused({ orchestrator: { provider: 'claudeAgent', model: 'claude-fable-5-2', options: { effort: 'medium' } }, rulings: 'x' })).toBeNull()
	})
})

describe('the service', () => {
	let h: Harness
	let work: string
	beforeEach(() => {
		h = setup()
		work = scratchRepo(h.dir).work
	})
	afterEach(() => h.close())

	test('a repository scope applies to that repository only, matched without case', async () => {
		git(work, 'remote', 'set-url', 'origin', 'git@github.com:Acme/API.git')
		const other = scratchRepo(join(h.dir, 'second'), 'acme/web').work
		expect((await h.call('PUT', '/api/settings/repo:acme/api', { stages: { review: { provider: 'claudeAgent', model: 'claude-opus-5-5' } } })).status).toBe(200)
		const api = await h.call('POST', '/api/settings/resolve', { cwd: work })
		expect(api.body.repo).toBe('acme/api')
		expect(api.body.settings.stages.review.model).toBe('claude-opus-5-5')
		expect(api.body.sources['stages.review']).toBe('repo')
		const web = await h.call('POST', '/api/settings/resolve', { cwd: other })
		expect(web.body.settings.stages.review.model).toBe('gpt-6-astra')
	})

	test('a bad setting is refused naming the key', async () => {
		const res = await h.call('PUT', '/api/settings/global', { reviewRounds: 9 })
		expect(res.status).toBe(400)
		expect(res.body.error).toContain('reviewRounds')
	})

	test('a running issue keeps its settings until it starts again', async () => {
		await h.as('t1')('POST', '/api/issue/start', { cwd: work, title: 'x' })
		await h.call('PUT', '/api/settings/global', { stages: { research: { provider: 'codex', model: 'gpt-6-luna' } } })
		const before = await h.as('t1')('POST', '/api/issue/run', { stage: 'research' })
		expect(before.body.target.model).toBe('claude-sonnet-5-5')
		expect((await h.call('POST', '/api/settings/resolve', { cwd: work })).body.settings.stages.research.model).toBe('gpt-6-luna')
		await h.as('t1')('POST', '/api/issue/start', { cwd: work })
		const after = await h.as('t1')('POST', '/api/issue/run', { stage: 'research' })
		expect(after.body.target.model).toBe('gpt-6-luna')
		const status = await h.as('t1')('POST', '/api/issue/status', {})
		expect(status.body.runs.map((r: { model: string }) => r.model)).toEqual(['claude-sonnet-5-5', 'gpt-6-luna'])
	})
})

test('the review keys validate, resolve by layer with a list replacing the list below, and name a bad login', () => {
	const file = validate({ reviewers: ['anna', 'acme/backend'], bots: ['greptile-apps[bot]'], approval: 'required', merge: 'never', ignore: ['copilot-pull-request-reviewer'], reviewOverdueHours: 48 })
	const { settings, sources } = resolve({ global: { reviewers: ['bob'], trust: ['contractor'] }, file, repo: { merge: 'ask' } })
	expect(settings.reviewers).toEqual(['anna', 'acme/backend'])
	expect(settings.trust).toEqual(['contractor'])
	expect(settings.merge).toBe('ask')
	expect(settings.approval).toBe('required')
	expect(sources).toMatchObject({ reviewers: 'file', trust: 'global', merge: 'repo', bots: 'file', reviewOverdueHours: 'file' })
	expect(() => validate({ reviewers: ['@anna'] })).toThrow('reviewers[0]: @anna is not a GitHub login or org/team')
	expect(() => validate({ trust: ['two words'] })).toThrow('trust[0]')
	expect(() => validate({ merge: 'sometimes' })).toThrow('merge: must be one of auto, ask, never')
	expect(() => validate({ reviewOverdueHours: 0 })).toThrow('reviewOverdueHours: must be a whole number from 1 to 720')
	expect(resolve({}).settings).toMatchObject({ reviewers: [], bots: [], approval: 'auto', merge: 'auto', trust: [], ignore: [], reviewOverdueHours: 24 })
})

test('a stage can name a fallback target or chain, and --fallback steps through the chain after failures', async () => {
	const first = { provider: 'claudeAgent', model: 'claude-opus-5-5', options: { effort: 'high' } }
	const second = { provider: 'antigravity', model: 'gemini-4-neon' }
	const { settings, sources } = resolve({
		global: { stages: { review: { fallback: first } } },
		repo: { stages: { review: { provider: 'codex', model: 'gpt-6-luna' } } }
	})
	expect(settings.stages.review).toMatchObject({ provider: 'codex', model: 'gpt-6-luna', fallback: first })
	expect(sources['stages.review.fallback']).toBe('global')
	expect(stageTarget(settings, 'review', true)).toEqual(first)
	expect(stageTarget(settings, 'review')).toEqual({ provider: 'codex', model: 'gpt-6-luna' })
	expect(stageTarget(resolve({}).settings, 'review', true)).toBeNull()

	const chained = resolve({ file: { stages: { review: { fallback: [first, second] } } } }).settings
	expect(stageFallbacks(chained, 'review')).toEqual([first, second])
	expect(stageTarget(chained, 'review', 1)).toEqual(first)
	expect(stageTarget(chained, 'review', 2)).toEqual(second)
	expect(stageTarget(chained, 'review', 3)).toBeNull()

	expect(() => validate({ stages: { review: { fallback: { provider: 'codex' } } } })).toThrow('stages.review.fallback: provider and model must be given together')
	expect(() => validate({ stages: { review: { fallback: [] } } })).toThrow('stages.review.fallback: must be a target or a non-empty list of targets')
	expect(() => validate({ stages: { review: { fallback: [first, { provider: 'antigravity' }] } } })).toThrow('stages.review.fallback[1]: provider and model must be given together')
	expect(() => validate({ stages: { land: { fallback: first } } })).toThrow('stages.land.fallback: unknown key')

	const h = setup()
	try {
		const work = scratchRepo(h.dir).work
		await h.call('PUT', '/api/settings/global', { stages: { review: { fallback: [first, second] } } })
		await h.as('t-chain')('POST', '/api/issue/start', { cwd: work, title: 'Fallback chain' })
		const r1 = await h.as('t-chain')('POST', '/api/issue/run', { stage: 'review', fallback: true })
		expect(r1.status).toBe(200)
		expect(r1.body.target).toEqual(first)
		await h.as('t-chain')('POST', `/api/runs/${r1.body.run}/report`, { text: 'usage limit', failed: true })
		const r2 = await h.as('t-chain')('POST', '/api/issue/run', { stage: 'review', fallback: true })
		expect(r2.status).toBe(200)
		expect(r2.body.target).toEqual(second)
		await h.as('t-chain')('POST', `/api/runs/${r2.body.run}/report`, { text: 'usage limit', failed: true })
		const r3 = await h.as('t-chain')('POST', '/api/issue/run', { stage: 'review', fallback: true })
		expect(r3.status).toBe(400)
		expect(r3.body.error).toContain('every fallback for review')
	} finally {
		h.close()
	}
})

test('setup and previewProfile validate, and resolve by layer with a setup list replacing the list below', () => {
	const file = validate({ setup: ['pnpm install --frozen-lockfile', 'bunx buncargo setup --yes'], previewProfile: 'lite' })
	const { settings, sources } = resolve({ global: { setup: ['bun install'] }, file, repo: { previewProfile: 'full' } })
	expect(settings.setup).toEqual(['pnpm install --frozen-lockfile', 'bunx buncargo setup --yes'])
	expect(settings.previewProfile).toBe('full')
	expect(sources).toMatchObject({ setup: 'file', previewProfile: 'repo' })
	expect(resolve({}).settings).toMatchObject({ setup: [], previewProfile: '' })
	expect(() => validate({ setup: 'pnpm install' })).toThrow('setup: must be a list of commands')
	expect(() => validate({ setup: ['pnpm install', ' '] })).toThrow('setup[1]: must be a command')
	expect(() => validate({ previewProfile: 'lite --apps=x' })).toThrow('previewProfile: lite --apps=x is not a profile name')
})

test('reviewPipeline resolves per field, with its orchestrator defaulting to Opus on high effort', () => {
	expect(resolve({}).settings.reviewPipeline.orchestrator).toEqual({ provider: 'claudeAgent', model: 'claude-opus-5-5', options: { effort: 'high' } })

	const { settings, sources } = resolve({ repo: validate({ reviewPipeline: { note: 'Check the RLS policies.' } }) })
	expect(settings.reviewPipeline).toEqual({ orchestrator: defaults.reviewPipeline.orchestrator, note: 'Check the RLS policies.' })
	expect(sources).toMatchObject({ 'reviewPipeline.orchestrator': 'default', 'reviewPipeline.note': 'repo', 'reviewPipeline.intake': 'default' })

	expect(() => validate({ reviewPipeline: { rounds: 2 } })).toThrow('reviewPipeline.rounds: unknown key')
	expect(() => validate({ reviewPipeline: { orchestrator: { model: 'x' } } })).toThrow('reviewPipeline.orchestrator: provider and model must be given together')
})

test('review intake fills its missing fields, and refuses auto all without teams, a cap outside 1-10 and a bad team slug', () => {
	const repo = validate({ reviewPipeline: { intake: { auto: 'direct' } } }, 'settings', 'repo')
	const { settings, sources } = resolve({ repo })
	expect(settings.reviewPipeline.intake).toEqual({ auto: 'direct', teams: [], cap: 3 })
	expect(sources['reviewPipeline.intake']).toBe('repo')

	const intake = (value: Record<string, unknown>) => () => validate({ reviewPipeline: { intake: value } }, 'settings', 'repo')
	expect(intake({ auto: 'all' })).toThrow('reviewPipeline.intake.teams: auto all needs at least one team')
	expect(intake({ auto: 'all', teams: [] })).toThrow('reviewPipeline.intake.teams: auto all needs at least one team')
	expect(intake({ cap: 0 })).toThrow('reviewPipeline.intake.cap: must be a whole number from 1 to 10')
	expect(intake({ cap: 11 })).toThrow('reviewPipeline.intake.cap')
	expect(intake({ teams: ['Backend'] })).toThrow('reviewPipeline.intake.teams[0]: Backend is not a team slug')
	expect(intake({ auto: 'mention' })).toThrow('reviewPipeline.intake.auto: must be one of off, direct, all')
	expect(intake({ auto: 'all', teams: ['backend-core'], cap: 10 })).not.toThrow()
})

test('review intake is kept on this machine: a config file or the all-projects layer refuses it', () => {
	const layer = { reviewPipeline: { intake: { auto: 'direct' } } }
	const message = "reviewPipeline.intake: kept on this machine only; set it in the page's Settings"
	expect(() => validate(layer, 'factory.config.yaml', 'file')).toThrow(message)
	expect(() => validate(layer, 'settings', 'global')).toThrow(message)
	expect(() => validate(layer, 'settings', 'repo')).not.toThrow()
	expect(() => validate(layer)).not.toThrow()

	expect(parseConfig('reviewPipeline:\n  intake:\n    auto: direct\n').error).toBe(`factory.config.yaml: ${message}`)
	expect(parseConfig('reviewPipeline:\n  note: Check the RLS policies.\n').file).toEqual({ reviewPipeline: { note: 'Check the RLS policies.' } })
})

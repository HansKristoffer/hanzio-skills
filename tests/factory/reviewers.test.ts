import { expect, test } from 'bun:test'
import { pickReviewers, reviewerCandidates } from '../../.claude/skills/factory/app/reviewers.ts'
import { defaults, resolve } from '../../.claude/skills/factory/app/settings.ts'

const astra = { provider: 'codex', model: 'gpt-6-astra' }
const opus = { provider: 'claudeAgent', model: 'claude-opus-5-5' }
const neon = { provider: 'antigravity', model: 'gemini-4-neon' }
const models = (ts: { model?: string }[]) => ts.map((t) => t.model)

test('the candidates are the review target and its chain, with the plan target only when the chain has one provider', () => {
	expect(models(reviewerCandidates(defaults))).toEqual(['gpt-6-astra', 'claude-opus-5-5'])
	const { settings } = resolve({ global: { stages: { review: { ...astra, fallback: [neon, astra] } } } })
	expect(models(reviewerCandidates(settings))).toEqual(['gpt-6-astra', 'gemini-4-neon'])
})

test('size S gets one reviewer off the implementer provider; larger sizes get two on different providers', () => {
	const small = pickReviewers([opus, astra, neon], { size: 'S', implementer: 'claudeAgent' })
	expect(small.count).toBe(1)
	expect(models(small.picked)).toEqual(['gpt-6-astra'])
	expect(models(small.spares)).toEqual(['claude-opus-5-5', 'gemini-4-neon'])
	const large = pickReviewers([opus, astra, neon], { size: 'M', implementer: 'claudeAgent' })
	expect(models(large.picked)).toEqual(['gpt-6-astra', 'gemini-4-neon'])
	const twoProviders = pickReviewers([opus, astra], { size: 'M', implementer: 'claudeAgent' })
	expect(models(twoProviders.picked)).toEqual(['gpt-6-astra', 'claude-opus-5-5'])
	expect(pickReviewers([opus, astra], { size: null, implementer: 'codex' }).count).toBe(2)
})

test('a model whose last run on the issue failed is a spare, last in line', () => {
	const pick = pickReviewers([astra, opus, neon], { size: 'L', implementer: 'claudeAgent', failed: new Set(['codex/gpt-6-astra']) })
	expect(models(pick.picked)).toEqual(['gemini-4-neon', 'claude-opus-5-5'])
	expect(models(pick.spares)).toEqual(['gpt-6-astra'])
})

test('one provider in the settings gives one reviewer, whatever the size', () => {
	const pick = pickReviewers([astra, { provider: 'codex', model: 'gpt-6' }], { size: 'M', implementer: 'claudeAgent' })
	expect(models(pick.picked)).toEqual(['gpt-6-astra'])
})

// Replays historical factory issues against candidate deterministic risk-floor settings and reports an
// asymmetric risk matrix: leaks (previously held/rejected, now clear) vs added holds (noise delta).
import { DEFAULT_RISK_MAX_LINES, riskFloor, type PrState } from './pr.ts'

export type ReplayIssue = {
	id: string
	title: string
	repo: string
	outcome: string | null
	pr: PrState | null
	reviewRisk: { door?: string; reach?: string } | null
	riskRule: string | null
	/** Decisions answered on this issue, used to detect human rejections (`Do not merge`, `Change`). */
	decisions: { kind: string; answer: string | null }[]
	/** Repo's configured riskPaths (used when no override is passed). */
	repoRiskPaths: string[]
}

export type ReplayOptions = {
	maxLines?: number
	/** When given, replaces each repo's own `riskPaths` for the replay run. */
	riskPaths?: string[]
}

export type ReplayEntry = {
	issue: string
	repo: string
	title: string
	baselineReason: string | null
	candidateReasons: string[]
}

export type ReplayResult = {
	evaluated: number
	maxLines: number
	riskPathsOverride: string[] | null
	leaks: ReplayEntry[]
	addedHolds: ReplayEntry[]
	unchangedHeld: number
	unchangedClear: number
}

function baselineHoldReason(issue: ReplayIssue): string | null {
	const reasons: string[] = []
	if (issue.riskRule) reasons.push(`risk rule: ${issue.riskRule}`)
	if (issue.decisions.some((d) => d.kind === 'merge' && d.answer !== null && d.answer !== 'Merge')) {
		reasons.push('merge rejected by reviewer')
	}
	if (issue.decisions.some((d) => d.kind === 'plan' && d.answer !== null && /^Change\b/i.test(d.answer))) {
		reasons.push('plan sent back for changes')
	}
	return reasons.length ? reasons.join('; ') : null
}

/** Evaluates historical issues with a synced PR against candidate risk-floor rules. */
export function runReplay(issues: ReplayIssue[], options: ReplayOptions = {}): ReplayResult {
	const maxLines = options.maxLines ?? DEFAULT_RISK_MAX_LINES
	const override = options.riskPaths ?? null
	const leaks: ReplayEntry[] = []
	const addedHolds: ReplayEntry[] = []
	let evaluated = 0
	let unchangedHeld = 0
	let unchangedClear = 0

	for (const issue of issues) {
		if (!issue.pr) continue
		evaluated++
		const baselineReason = baselineHoldReason(issue)
		const baselineHeld = baselineReason !== null
		const candidateReasons = riskFloor({
			pr: issue.pr,
			reviewRisk: issue.reviewRisk,
			riskPaths: override ?? issue.repoRiskPaths,
			maxLines
		})
		const candidateHeld = candidateReasons.length > 0
		if (baselineHeld && !candidateHeld) {
			leaks.push({ issue: issue.id, repo: issue.repo, title: issue.title, baselineReason, candidateReasons })
		} else if (!baselineHeld && candidateHeld) {
			addedHolds.push({ issue: issue.id, repo: issue.repo, title: issue.title, baselineReason, candidateReasons })
		} else if (baselineHeld && candidateHeld) {
			unchangedHeld++
		} else {
			unchangedClear++
		}
	}

	return {
		evaluated,
		maxLines,
		riskPathsOverride: override,
		leaks,
		addedHolds,
		unchangedHeld,
		unchangedClear
	}
}

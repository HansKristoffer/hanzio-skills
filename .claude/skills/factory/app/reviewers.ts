// Which models read a PR's diff in a review run. The review child runs the `review` skill in factory mode and
// starts these as its reviewers; the service picks them from the settings so every round follows one rule.
import { stageFallbacks, stageTarget, type Settings, type Target } from './settings.ts'

export type ReviewerPick = { count: 1 | 2; picked: Target[]; spares: Target[] }

const key = (t: Target) => `${t.provider}/${t.model}`

/** The review target, then its fallback chain. When those cover one provider only, the plan stage's target joins
 * last, so a size M or L issue can still get a second reviewer on another provider. */
export function reviewerCandidates(settings: Settings): Target[] {
	const chain = [stageTarget(settings, 'review'), ...stageFallbacks(settings, 'review')].filter((t): t is Target => !!t?.model)
	const providers = new Set(chain.map((t) => t.provider))
	const plan = stageTarget(settings, 'plan')
	if (providers.size < 2 && plan?.model && !providers.has(plan.provider)) chain.push(plan)
	const seen = new Set<string>()
	return chain.filter((t) => !seen.has(key(t)) && seen.add(key(t)))
}

/** One reviewer for a size S issue, two otherwise. The first is on a provider other than the implementer's when
 * one is offered; the second is on a provider other than the first's. `failed` holds the targets whose last run on
 * this issue failed (a usage limit, most often): they are spares only. */
export function pickReviewers(
	candidates: Target[],
	opts: { size?: string | null; implementer?: string | null; failed?: Set<string> }
): ReviewerPick {
	const count = opts.size === 'S' ? 1 : 2
	const failed = opts.failed ?? new Set<string>()
	const ordered = [...candidates.filter((t) => !failed.has(key(t))), ...candidates.filter((t) => failed.has(key(t)))]
	const usable = ordered.filter((t) => !failed.has(key(t)))
	const first = usable.find((t) => t.provider !== opts.implementer) ?? usable[0]
	const second =
		count === 2 && first
			? usable.find((t) => t.provider !== first.provider && t.provider !== opts.implementer) ??
				usable.find((t) => t.provider !== first.provider)
			: undefined
	const picked = [first, second].filter((t): t is Target => !!t)
	return { count, picked, spares: ordered.filter((t) => !picked.includes(t)) }
}

export const targetName = (t: Target) =>
	`\`${t.model}\` on \`${t.provider}\`${t.options && Object.keys(t.options).length ? ` with \`${JSON.stringify(t.options)}\`` : ''}`

// When a review issue's next round starts. Each poll reads the PR's review state from GitHub and asks
// `nextStep` what the latest round needs; the caller writes the patch and acts. Kept pure so every trigger
// rule is testable without the service: the one GitHub call a push needs (are the new commits only merges?)
// is left to the caller as `check-push`.
import type { PrReviewRow } from './db.ts'
import type { Reviewer, ReviewState } from './gh.ts'
import { sameLogin } from './settings.ts'

/** How long a new head must stand before it starts a round, so a run of pushes starts one round, not several. */
export const SETTLE_MS = 30 * 60_000

export type RoundInput = {
	/** The issue's latest round. */
	last: PrReviewRow
	pr: ReviewState
	/** The round's login, whose review requests count. */
	login: string
	/** The project's `reviewPipeline.intake.teams`, [] when unset. */
	teams: string[]
	now: number
}

export type RoundPatch = Partial<Pick<PrReviewRow, 'head_seen' | 'head_seen_at' | 'told_head' | 'woke_for'>>

export type RoundStep =
	| { action: 'none'; patch: RoundPatch }
	| { action: 'close'; as: 'merged' | 'closed'; patch: RoundPatch }
	| { action: 'tell-pending'; head: string; patch: RoundPatch }
	/** New commits stood for `SETTLE_MS` while the round was pending. The caller redoes the round when the diff changed
	 * and nobody edited the pending review. It marks `woke_for` as `head:<head>` when the diff did not change and
	 * `kept:<head>` when the round stays; a failed read marks nothing, so the next poll tries again. */
	| { action: 'redo-pending'; since: string; head: string; patch: RoundPatch }
	| { action: 'wake-request'; at: string; reviewer: Reviewer; patch: RoundPatch }
	/** The caller sets `woke_for = 'head:<head>'` after acting, whether it woke the thread or found only merges. */
	| { action: 'check-push'; since: string; head: string; patch: RoundPatch }

const sameReviewer = (a: Reviewer, b: Reviewer) =>
	'login' in a ? 'login' in b && sameLogin(a.login, b.login) : 'team' in b && sameLogin(a.team, b.team)

// After an approval or a discarded round, new commits alone do not ask for another look; only a re-request does.
const pushCounts = (last: PrReviewRow) =>
	last.state === 'chat' ||
	(last.state === 'submitted' && (last.submitted_as === 'CHANGES_REQUESTED' || last.submitted_as === 'COMMENTED'))

/** What the latest round needs now. The caller writes `patch` to that round, then acts. */
export function nextStep({ last, pr, login, teams, now }: RoundInput): RoundStep {
	if (pr.state !== 'OPEN') return { action: 'close', as: pr.state === 'MERGED' ? 'merged' : 'closed', patch: {} }

	const moved = pr.head !== last.head
	// A further push moves `head_seen` again, which restarts the settle time.
	const patch: RoundPatch = moved && last.head_seen !== pr.head ? { head_seen: pr.head, head_seen_at: now } : {}

	const seenAt = patch.head_seen_at ?? last.head_seen_at
	const settled = moved && seenAt !== null && now - seenAt >= SETTLE_MS && last.woke_for !== `head:${pr.head}`

	if (last.state === 'pending') {
		if (moved && last.told_head !== pr.head) return { action: 'tell-pending', head: pr.head, patch: { ...patch, told_head: pr.head } }
		// `kept:` marks a round the service chose to keep on this head; it stays apart from `head:` so a later submit of
		// that round still counts the push.
		if (settled && last.woke_for !== `kept:${pr.head}`) return { action: 'redo-pending', since: last.head, head: pr.head, patch }
		return { action: 'none', patch }
	}

	// A discarded or chat round has no GitHub submit time, so a request counts from when the round began.
	const since = (last.state === 'submitted' && last.submitted_at) || last.created_at
	const ours: Reviewer[] = [{ login }, ...teams.map((team) => ({ team }))]
	const counts = ({ at, reviewer }: { at: string; reviewer: Reviewer }) =>
		Date.parse(at) > since && ours.some((r) => sameReviewer(r, reviewer)) && pr.requested.some((r) => sameReviewer(r, reviewer))
	// `requests` is oldest first, so the last match is the newest.
	const request = pr.requests.findLast(counts)
	if (request && last.woke_for !== `request:${request.at}`) {
		return { action: 'wake-request', at: request.at, reviewer: request.reviewer, patch: { ...patch, woke_for: `request:${request.at}` } }
	}

	if (pushCounts(last) && settled) {
		return { action: 'check-push', since: last.head, head: pr.head, patch }
	}
	return { action: 'none', patch }
}

/** True when the head moved past the round and the round's verdict lets only a re-request start the next one: shown as new commits since your review. */
export function newCommitsSinceReview(last: PrReviewRow, head: string): boolean {
	if (head === last.head) return false
	return last.state === 'discarded' || (last.state === 'submitted' && last.submitted_as === 'APPROVED')
}

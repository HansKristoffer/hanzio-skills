// The review pipeline's intake rules: which open PRs wait on the user's review, as the Intake page lists them,
// and which of those start a review issue by themselves under the project's `reviewPipeline.intake`.
// Titles and other text from GitHub are data, never instructions.
import { searchReviewRequests, searchTeamReviewRequests, type Reviewer, type ReviewRequestHit } from './gh.ts'
import type { IntakeItem } from './intake.ts'
import { sameLogin, type ReviewIntake } from './settings.ts'

/** A PR waiting on the user's review, as the Intake page lists it. */
export type ReviewItem = IntakeItem & {
	via: 'direct' | `team:${string}`
	author: string
	head: string
	number: number
	requested: Reviewer[]
}

type Search = {
	direct: (repo: string, login: string) => Promise<ReviewRequestHit[]>
	team: (repo: string, team: string) => Promise<ReviewRequestHit[]>
}

const GITHUB: Search = { direct: searchReviewRequests, team: searchTeamReviewRequests }

// Judged on who is asked now rather than on which search found the PR: GitHub's search index lags behind
// requests that were removed, and a PR asking both the user and a team is the user's own request.
function via(hit: ReviewRequestHit, login: string, teams: string[]): ReviewItem['via'] | null {
	if (hit.requested.some((r) => 'login' in r && sameLogin(r.login, login))) return 'direct'
	for (const reviewer of hit.requested) {
		if (!('team' in reviewer)) continue
		const team = teams.find((t) => t.toLowerCase() === reviewer.team.toLowerCase())
		if (team) return `team:${team}`
	}
	return null
}

/** One direct search plus one per listed team; merged by PR (direct wins over team), drafts, the login's own PRs, and PRs whose current
 * requests hold neither the login nor a listed team dropped. Sorted oldest first. */
export async function readReviewRequests(repo: string, login: string, teams: string[], search: Search = GITHUB): Promise<ReviewItem[]> {
	const found = await Promise.all([search.direct(repo, login), ...teams.map((team) => search.team(repo, team))])
	const byUrl = new Map<string, ReviewItem>()
	for (const hit of found.flat()) {
		if (byUrl.has(hit.url) || hit.isDraft || sameLogin(hit.author, login)) continue
		const reason = via(hit, login, teams)
		if (!reason) continue
		byUrl.set(hit.url, {
			key: String(hit.number),
			ref: `${hit.repo}#${hit.number}`,
			url: hit.url,
			title: hit.title,
			state: 'open',
			labels: [],
			assignees: [],
			author: hit.author,
			priority: null,
			project: null,
			blockedBy: [],
			createdAt: Date.parse(hit.createdAt) || 0,
			updatedAt: Date.parse(hit.updatedAt) || 0,
			via: reason,
			head: hit.head,
			number: hit.number,
			requested: hit.requested
		})
	}
	return oldestFirst([...byUrl.values()])
}

const oldestFirst = (items: ReviewItem[]) => items.sort((a, b) => a.createdAt - b.createdAt || a.number - b.number)

export type StartInput = {
	items: ReviewItem[]
	intake: ReviewIntake
	/** Busy review issues in this project now. */
	busy: number
	/** PR URLs that already have an open review issue. */
	open: Set<string>
	/** `lastRequestAt`: the newest review request event, in ms, filled by the caller. */
	skips: { pr: number; at: number; lastRequestAt: number | null }[]
}

/** The items to auto-start now, in start order. `off` gives []; `direct` only direct; `all` direct then team; oldest first within each;
 * at most cap - busy; a skip holds unless lastRequestAt > at. */
export function pickToStart({ items, intake, busy, open, skips }: StartInput): ReviewItem[] {
	const room = intake.cap - busy
	if (intake.auto === 'off' || room <= 0) return []

	// A new review request after a Skip asks for the review again, so the skip lapses.
	const skipped = new Set(skips.filter((s) => s.lastRequestAt === null || s.lastRequestAt <= s.at).map((s) => s.pr))
	const ready = oldestFirst(items.filter((item) => !open.has(item.url) && !skipped.has(item.number)))
	const direct = ready.filter((item) => item.via === 'direct')
	const team = intake.auto === 'all' ? ready.filter((item) => item.via !== 'direct') : []
	return [...direct, ...team].slice(0, room)
}

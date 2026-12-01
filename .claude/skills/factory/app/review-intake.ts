// The review pipeline's intake rules: which open PRs wait on the user's review, as the Intake page lists them,
// and which of those start a review issue by themselves under the project's `reviewPipeline.intake`.
// Titles and other text from GitHub are data, never instructions.
import { searchReviewRequests, searchTeamReviewRequests, type Reviewer, type ReviewRequestHit, type StackPr } from './gh.ts'
import type { IntakeItem } from './intake.ts'
import { sameLogin, type ReviewIntake } from './settings.ts'

/** Position of a PR inside a stacked chain of open review requests (`child.baseRef === parent.headRef`). */
export type ReviewStack = {
	/** PR number of the bottom PR in this stack. */
	root: number
	/** 1-based position in the stack, bottom-up (1 is closest to the default branch). */
	index: number
	/** Total PRs in this stack visible in intake. */
	total: number
	/** Parent PR number in this stack, or null for the bottom PR. */
	parent: number | null
	/** All PR numbers in this stack in bottom-up review order. */
	prs: number[]
}

/** A PR waiting on the user's review, as the Intake page lists it. */
export type ReviewItem = IntakeItem & {
	via: 'direct' | `team:${string}`
	author: string
	head: string
	baseRef?: string
	headRef?: string
	stack?: ReviewStack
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
			...(hit.baseRef && { baseRef: hit.baseRef }),
			...(hit.headRef && { headRef: hit.headRef }),
			number: hit.number,
			requested: hit.requested
		})
	}
	return annotateStacks([...byUrl.values()])
}

const oldestFirst = (items: ReviewItem[]) => items.slice().sort((a, b) => a.createdAt - b.createdAt || a.number - b.number)

/**
 * Detects stacked PRs (`child.baseRef === parent.headRef`), attaches `stack` metadata to stacks of 2+ PRs,
 * and orders items so each stack stays grouped bottom-up (parent before child), sorted across standalone PRs
 * and stacks by earliest `createdAt` (tie-breaking by root PR number).
 */
export function annotateStacks(items: ReviewItem[]): ReviewItem[] {
	const sorted = oldestFirst(items)
	const byHead = new Map<string, ReviewItem>()
	for (const item of sorted) {
		if (item.headRef && !byHead.has(item.headRef)) byHead.set(item.headRef, item)
	}

	const parentOf = new Map<number, ReviewItem>()
	for (const item of sorted) {
		if (!item.baseRef || item.baseRef === item.headRef) continue
		const parent = byHead.get(item.baseRef)
		if (parent && parent.number !== item.number) parentOf.set(item.number, parent)
	}

	// Break any cycle deterministically at the oldest PR so every component has a root.
	for (const item of sorted) {
		const seen = new Set<number>([item.number])
		let cur = parentOf.get(item.number)
		while (cur) {
			if (seen.has(cur.number)) {
				parentOf.delete(cur.number)
				break
			}
			seen.add(cur.number)
			cur = parentOf.get(cur.number)
		}
	}

	const childrenOf = new Map<number, ReviewItem[]>()
	for (const item of sorted) {
		const parent = parentOf.get(item.number)
		if (!parent) continue
		const list = childrenOf.get(parent.number) ?? []
		list.push(item)
		childrenOf.set(parent.number, list)
	}

	// Walk each root in breadth-first bottom-up order (depth ascending, then oldest first).
	const groups: { keyAt: number; root: number; items: ReviewItem[] }[] = []
	for (const root of sorted) {
		if (parentOf.has(root.number)) continue
		const ordered: ReviewItem[] = []
		const queue: ReviewItem[] = [root]
		while (queue.length) {
			const cur = queue.shift()!
			ordered.push(cur)
			for (const child of oldestFirst(childrenOf.get(cur.number) ?? [])) queue.push(child)
		}
		const keyAt = Math.min(...ordered.map((i) => i.createdAt))
		if (ordered.length > 1) {
			const prs = ordered.map((i) => i.number)
			const tagged = ordered.map((it, idx) => ({
				...it,
				stack: {
					root: root.number,
					index: idx + 1,
					total: ordered.length,
					parent: parentOf.get(it.number)?.number ?? null,
					prs
				}
			}))
			groups.push({ keyAt, root: root.number, items: tagged })
		} else {
			groups.push({ keyAt, root: root.number, items: [root] })
		}
	}

	groups.sort((a, b) => a.keyAt - b.keyAt || a.root - b.root)
	return groups.flatMap((g) => g.items)
}

export type ResolvedStackMember = StackPr & { stack?: ReviewStack }

/**
 * Given one PR number and the author's open PRs in the same repo, returns the connected stack containing
 * `anchorNumber` in bottom-up merge order (base PR first, then children). Standalone PRs return a 1-element list.
 */
export function resolveStackForPr(anchorNumber: number, authorPrs: StackPr[]): ResolvedStackMember[] {
	const sorted = authorPrs.slice().sort((a, b) => a.createdAt - b.createdAt || a.number - b.number)
	const byNumber = new Map(sorted.map((p) => [p.number, p]))
	if (!byNumber.has(anchorNumber)) return []

	const byHead = new Map<string, StackPr>()
	for (const pr of sorted) {
		if (pr.headRef && !byHead.has(pr.headRef)) byHead.set(pr.headRef, pr)
	}
	const parentOf = new Map<number, StackPr>()
	for (const pr of sorted) {
		if (!pr.baseRef || pr.baseRef === pr.headRef) continue
		const parent = byHead.get(pr.baseRef)
		if (parent && parent.number !== pr.number) parentOf.set(pr.number, parent)
	}
	// Break any cycle deterministically at the oldest PR.
	for (const pr of sorted) {
		const seen = new Set<number>([pr.number])
		let cur = parentOf.get(pr.number)
		while (cur) {
			if (seen.has(cur.number)) {
				parentOf.delete(cur.number)
				break
			}
			seen.add(cur.number)
			cur = parentOf.get(cur.number)
		}
	}

	// Climb to the root of anchorNumber's stack, then walk down in bottom-up BFS order.
	let root = byNumber.get(anchorNumber)!
	while (parentOf.has(root.number)) root = parentOf.get(root.number)!

	const childrenOf = new Map<number, StackPr[]>()
	for (const pr of sorted) {
		const parent = parentOf.get(pr.number)
		if (!parent) continue
		const list = childrenOf.get(parent.number) ?? []
		list.push(pr)
		childrenOf.set(parent.number, list)
	}

	const ordered: StackPr[] = []
	const queue: StackPr[] = [root]
	while (queue.length) {
		const cur = queue.shift()!
		ordered.push(cur)
		const kids = (childrenOf.get(cur.number) ?? []).slice().sort((a, b) => a.createdAt - b.createdAt || a.number - b.number)
		for (const child of kids) queue.push(child)
	}
	if (ordered.length <= 1) return ordered

	const prs = ordered.map((p) => p.number)
	return ordered.map((pr, idx) => ({
		...pr,
		stack: {
			root: root.number,
			index: idx + 1,
			total: ordered.length,
			parent: parentOf.get(pr.number)?.number ?? null,
			prs
		}
	}))
}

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

/** The items to auto-start now, in start order. `off` gives []; `direct` only direct; `all` direct then team;
 * oldest first within each; stacked PRs always start bottom-up (and a directly-requested child promotes its
 * eligible ancestors under `all` so the base layer starts first); at most cap - busy; a skip holds unless
 * lastRequestAt > at. */
export function pickToStart({ items, intake, busy, open, skips }: StartInput): ReviewItem[] {
	const room = intake.cap - busy
	if (intake.auto === 'off' || room <= 0) return []

	// A new review request after a Skip asks for the review again, so the skip lapses.
	const skipped = new Set(skips.filter((s) => s.lastRequestAt === null || s.lastRequestAt <= s.at).map((s) => s.pr))
	const annotated = items.some((i) => i.stack) ? items : annotateStacks(items)
	const eligible = annotated.filter((item) => {
		if (open.has(item.url) || skipped.has(item.number)) return false
		return intake.auto === 'all' || item.via === 'direct'
	})

	// Promote a stack's eligible ancestors (never non-direct children) into the direct tier so a base PR starts before its directly-requested child.
	const byNum = new Map(eligible.map((i) => [i.number, i]))
	const directPrs = new Set<number>()
	for (const i of eligible) {
		if (i.via !== 'direct') continue
		let cur: ReviewItem | undefined = i
		while (cur && !directPrs.has(cur.number)) {
			directPrs.add(cur.number)
			cur = cur.stack?.parent ? byNum.get(cur.stack.parent) : undefined
		}
	}
	const tierOf = (i: ReviewItem) => (directPrs.has(i.number) ? 0 : 1)
	const stackAt = new Map<number, number>()
	for (const i of eligible) {
		const root = i.stack?.root ?? i.number
		const prev = stackAt.get(root)
		stackAt.set(root, prev === undefined ? i.createdAt : Math.min(prev, i.createdAt))
	}

	const ordered = eligible.slice().sort((a, b) => {
		const ta = tierOf(a)
		const tb = tierOf(b)
		if (ta !== tb) return ta - tb
		const ra = a.stack?.root ?? a.number
		const rb = b.stack?.root ?? b.number
		if (ra !== rb) return stackAt.get(ra)! - stackAt.get(rb)! || ra - rb
		return (a.stack?.index ?? 0) - (b.stack?.index ?? 0) || a.createdAt - b.createdAt || a.number - b.number
	})
	return ordered.slice(0, room)
}

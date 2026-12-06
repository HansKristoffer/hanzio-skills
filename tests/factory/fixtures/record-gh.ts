#!/usr/bin/env bun
// Records what `gh.ts` reads from real GitHub as fixtures, with logins, bodies, titles, URLs, ids and
// commits replaced, so the tests run on GitHub's real shapes. Usage:
//   bun fixtures/record-gh.ts <pr-url> <name>                    what `readPr` reads, to gh/<name>.json
//   bun fixtures/record-gh.ts --reviews <owner/repo> <login> [team...]
//     the review-request searches (the login's, then each team's) and `reviewState` of the first PR
//     found, to gh/reviews-search.json and gh/reviews-state.json
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ghGraphQl, parsePrUrl, readPr, REVIEW_QUERIES } from '../../../.claude/skills/factory/app/gh.ts'

// The answers as GitHub gives them, `{ data }`, which is what the fake `gh` replays.
const reviewReads = {
	search: async (q: string) => ({ data: await ghGraphQl(REVIEW_QUERIES.search, { q }) }),
	state: async (pr: string) => {
		const ref = parsePrUrl(pr)
		return { data: await ghGraphQl(REVIEW_QUERIES.state, { owner: ref.owner, name: ref.name, pr: ref.number }) }
	}
}

const people = new Map<string, string>()
const person = (login: string) => {
	if (!people.has(login)) people.set(login, `person-${people.size + 1}`)
	return people.get(login)!
}
const teams = new Map<string, string>()
const team = (slug: string) => {
	if (!teams.has(slug)) teams.set(slug, `team-${teams.size + 1}`)
	return teams.get(slug)!
}
let n = 0
const ids = new Map<string, string>()
const id = (value: string) => {
	if (!ids.has(value)) ids.set(value, `ID_${++n}`)
	return ids.get(value)!
}
// A commit keeps the shape of a sha, and the same commit keeps the same stand-in.
const commit = (value: string) => (value ? id(value).replace(/\D/g, '').padStart(40, 'c') : value)

function scrub(value: unknown, key = ''): unknown {
	if (Array.isArray(value)) return value.map((v) => scrub(v, key))
	if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>
		const bot = record.__typename === 'Bot' || record.is_bot === true
		return Object.fromEntries(
			Object.entries(record).map(([k, v]) => {
				if (k === 'login' && typeof v === 'string') return [k, bot ? v : person(v)]
				if (k === 'name' && 'login' in record) return [k, 'A Person']
				// A search hit's URL is the PR's own, which callers parse for its number.
				if (k === 'url' && typeof record.number === 'number') return [k, `https://github.com/acme/api/pull/${record.number}`]
				return [k, scrub(v, k)]
			})
		)
	}
	if (typeof value !== 'string') return value
	if (key === 'body') return value ? `body ${id(value)}${value.includes('<!-- factory:') ? ' <!-- factory:x -->' : ''}` : ''
	if (key === 'title') return `title ${id(value)}`
	if (key === 'slug') return team(value)
	if (key === 'headRefOid' || key === 'oid') return commit(value)
	if (key === 'id') return id(value)
	if (key === 'url' || key === 'detailsUrl') return `https://github.com/acme/api/pull/1#${id(value)}`
	if (key === 'path') return `src/file-${id(value)}.ts`
	return value
}

// The repository's own name shows up in rule sources and check names.
function write(name: string, raw: unknown, owner: string, repo: string) {
	const text = JSON.stringify(scrub(raw), null, '\t')
		.replace(new RegExp(`${owner}/${repo}`, 'gi'), 'acme/api')
		.replace(new RegExp(owner, 'gi'), 'acme')
		.replace(new RegExp(repo.replace(/-v\d+$/, ''), 'gi'), 'api')
	const file = join(import.meta.dir, 'gh', `${name}.json`)
	writeFileSync(file, `${text}\n`)
	return file
}

const args = process.argv.slice(2)
if (args[0] === '--reviews') {
	const [, slug, login, ...teamSlugs] = args
	if (!slug?.includes('/') || !login) throw new Error('usage: bun fixtures/record-gh.ts --reviews <owner/repo> <login> [team...]')
	const [owner, repo] = slug.split('/') as [string, string]
	const direct = await reviewReads.search(`is:pr is:open draft:false repo:${slug} user-review-requested:${login}`)
	const byTeam: Record<string, unknown> = {}
	for (const t of teamSlugs) byTeam[team(t)] = await reviewReads.search(`is:pr is:open draft:false repo:${slug} team-review-requested:${owner}/${t}`)
	const found = [direct, ...Object.values(byTeam)].flatMap((raw: any) => raw.data.search.nodes).find((node: any) => node.url)
	console.log(`wrote ${write('reviews-search', { direct, teams: byTeam }, owner, repo)}`)
	if (!found) console.log('no PR asks for this review: reviews-state.json was not written')
	else console.log(`wrote ${write('reviews-state', await reviewReads.state(found.url), owner, repo)}`)
} else {
	const [url, name] = args
	if (!url || !name) throw new Error('usage: bun fixtures/record-gh.ts <pr-url> <name>')
	const raw = await readPr(url)
	const [, owner, repo] = url.match(/github\.com\/([^/]+)\/([^/]+)/)!
	const file = write(name, raw, owner!, repo!)
	console.log(`wrote ${file}: ${raw.threads.length} threads, ${raw.reviews.length} reviews, ${raw.comments.length} comments`)
}

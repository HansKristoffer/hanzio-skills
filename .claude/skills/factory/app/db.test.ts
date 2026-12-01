import { expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { MIGRATIONS, openDatabase, parseResolved, pruneOld, type IssueRow } from './db.ts'
import { tempDir } from './fixtures/harness.ts'
import { defaults } from './settings.ts'

test('an issue from before the review pipeline migrates as a build issue, and pruning it drops its review rounds', () => {
	const home = tempDir()
	const now = Date.now()
	const closedAt = now - 100 * 24 * 60 * 60 * 1000

	// Its stored settings froze before `reviewPipeline` existed.
	const old = openDatabase(home, MIGRATIONS.slice(0, -1))
	old.query(`insert into issues (id, title, repo, root, settings, state, created_at, updated_at, closed_at)
		values ('i1', 'x', 'acme/api', '/x', $settings, 'closed', $at, $at, $at)`).run({
		settings: JSON.stringify({ settings: { reviewRounds: 4 }, sources: {} }),
		at: closedAt
	})
	old.close()

	const db = openDatabase(home)
	const row = db.query(`select * from issues where id = 'i1'`).get() as IssueRow
	expect(row.pipeline).toBe('build')
	expect(row.round_started_at).toBeNull()
	expect(parseResolved(row).settings.reviewPipeline).toEqual(defaults.reviewPipeline)
	expect(parseResolved(row).settings.reviewRounds).toBe(4)

	db.query(`insert into pr_reviews (id, issue_id, round, head, login, recommend, blocking, comments, state, created_at)
		values ('r1', 'i1', 1, 'abc', 'anna', 'comment', 0, 2, 'pending', $at)`).run({ at: closedAt })
	pruneOld(db, now)
	expect(db.query('select count(*) as n from pr_reviews').get()).toEqual({ n: 0 })

	db.close()
	rmSync(home, { recursive: true, force: true })
})

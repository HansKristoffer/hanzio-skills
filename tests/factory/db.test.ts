import { expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { MIGRATIONS, openDatabase, parseResolved, pruneOld, type IssueRow } from '../../.claude/skills/factory/app/db.ts'
import { tempDir } from './fixtures/harness.ts'
import { defaults } from '../../.claude/skills/factory/app/settings.ts'

const migrationsBefore = (needle: string) => {
	const idx = MIGRATIONS.findIndex((m) => m.includes(needle))
	if (idx < 0) throw new Error(`migration containing ${needle} not found`)
	return MIGRATIONS.slice(0, idx)
}

test('independent ticket waits keep the original reply age and wake time when upgrading', () => {
	const home = tempDir()
	const old = openDatabase(home, migrationsBefore('create table ticket_waits'))
	old.run(`insert into issues (id, title, repo, root, settings, pipeline, waiting_on, waiting_note, waiting_since, wake_at, created_at, updated_at)
		values ('t', 'Test', 'acme/api', '/x', '{}', 'resolve', 'reply', 'Support', 123, 987, 10, 125)`)
	old.run(`insert into decisions (id, issue_id, kind, question, recommendation, asked_at)
		values ('d1', 't', 'question', 'Tell Support?', 'Send', 100)`)
	old.close()
	const db = openDatabase(home)
	expect(db.query('select issue_id, kind, note, since, until, notified from ticket_waits').values()).toEqual([['t', 'reply', 'Support', 123, 987, null]])
	expect(db.query('select ticket_revision, evidence_digest from decisions where id = ?').get('d1')).toEqual({ ticket_revision: 0, evidence_digest: '' })
	db.close()
	rmSync(home, { recursive: true, force: true })
})

test('adding resolve preserves existing pipelines, waits and related rows', () => {
	const home = tempDir()
	const old = openDatabase(home, migrationsBefore('rename column pipeline'))
	old.run(`insert into issues (id, title, repo, root, settings, pipeline, waiting_on, created_at, updated_at) values
		('b', 'Build', 'acme/api', '/x', '{}', 'build', 'checks', 1, 1),
		('r', 'Review', 'acme/api', '/x', '{}', 'review', null, 2, 2);
		insert into events (issue_id, at, kind, text) values ('r', 2, 'report', 'review saved');`)
	old.close()
	const db = openDatabase(home)
	expect(db.query('select pipeline, waiting_on from issues order by id').values()).toEqual([['build', 'checks'], ['review', null]])
	expect(db.query('select text from events').values()).toEqual([['review saved']])
	expect(db.query('pragma foreign_key_check').all()).toEqual([])
	db.close()
	rmSync(home, { recursive: true, force: true })
})

test('an issue from before the review pipeline migrates as a build issue, and pruning it drops its review rounds', () => {
	const home = tempDir()
	const now = Date.now()
	const closedAt = now - 100 * 24 * 60 * 60 * 1000

	// Its stored settings froze before `reviewPipeline` existed.
	const old = openDatabase(home, migrationsBefore('create table pr_reviews ('))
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

	db.query(`insert into pr_reviews (id, issue_id, pr_url, round, head, login, recommend, blocking, comments, state, created_at)
		values ('r1', 'i1', 'https://github.com/acme/api/pull/1', 1, 'abc', 'anna', 'comment', 0, 2, 'pending', $at)`).run({ at: closedAt })
	db.query('insert into settings (scope, value) values (?, ?)').run('ninja:comments:i1', '{}')
	pruneOld(db, now)
	expect(db.query("select * from settings where scope = 'ninja:comments:i1'").get()).toBeNull()
	expect(db.query('select count(*) as n from pr_reviews').get()).toEqual({ n: 0 })

	db.close()
	rmSync(home, { recursive: true, force: true })
})

test('open plan findings followed by a newer done plan run migrate as fixed, leaving unrevised ones open', () => {
	const home = tempDir()
	const now = Date.now()
	const old = openDatabase(home, migrationsBefore('update findings'))
	old.query(`insert into issues (id, title, repo, root, settings, created_at, updated_at)
		values ('i1', 'Revised plan', 'acme/api', '/x', '{}', $at, $at), ('i2', 'Unrevised plan', 'acme/api', '/x', '{}', $at, $at)`).run({ at: now })
	old.query(`insert into runs (id, issue_id, stage, subject, state, started_at, ended_at) values
		('p1', 'i1', 'plan', null, 'done', 1, 2),
		('rv1', 'i1', 'review', 'plan', 'done', 3, 4),
		('p2', 'i1', 'plan', null, 'done', 5, 6),
		('p3', 'i2', 'plan', null, 'done', 1, 2),
		('rv2', 'i2', 'review', 'plan', 'done', 3, 4)`).run()
	old.query(`insert into findings (id, issue_id, run_id, subject, severity, title, text) values
		('f1', 'i1', 'rv1', 'plan', 'important', 'Fix SQL cutoff', 'Details'),
		('f2', 'i2', 'rv2', 'plan', 'important', 'Still open', 'Details')`).run()
	old.close()

	const db = openDatabase(home)
	const rows = db.query('select id, outcome, outcome_note, outcome_run from findings order by id').all()
	expect(rows).toEqual([
		{ id: 'f1', outcome: 'fixed', outcome_note: 'Addressed in revised plan', outcome_run: 'p2' },
		{ id: 'f2', outcome: null, outcome_note: null, outcome_run: null }
	])
	db.close()
	rmSync(home, { recursive: true, force: true })
})

test('pr_reviews backfills pr_url from issues.pr_url and allows multiple PRs at round 1 on one stack issue', () => {
	const home = tempDir()
	const now = Date.now()
	const old = openDatabase(home, migrationsBefore('create table pr_reviews_new'))
	old.query(`insert into issues (id, title, repo, root, pr_url, settings, pipeline, created_at, updated_at)
		values ('i1', 'Single PR', 'acme/api', '/x', 'https://github.com/acme/api/pull/10', '{}', 'review', $at, $at)`).run({ at: now })
	old.query(`insert into pr_reviews (id, issue_id, round, head, login, recommend, blocking, comments, state, created_at, woke_for)
		values ('rv1', 'i1', 1, 'abc', 'anna', 'approve', 0, 1, 'pending', $at, 'close:merged')`).run({ at: now })
	old.close()

	const db = openDatabase(home)
	const existing = db.query(`select id, pr_url, round, closed_as, followup_handled_at from pr_reviews where id = 'rv1'`).get()
	expect(existing).toEqual({ id: 'rv1', pr_url: 'https://github.com/acme/api/pull/10', round: 1, closed_as: 'merged', followup_handled_at: null })
	db.query(`insert into pr_reviews (id, issue_id, pr_url, round, head, login, recommend, blocking, comments, state, created_at)
		values ('rv2', 'i1', 'https://github.com/acme/api/pull/11', 1, 'def', 'anna', 'request-changes', 1, 2, 'pending', $at)`).run({ at: now })
	expect(db.query(`select count(*) as n from pr_reviews where issue_id = 'i1'`).get()).toEqual({ n: 2 })

	db.close()
	rmSync(home, { recursive: true, force: true })
})

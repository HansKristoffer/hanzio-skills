// The service's SQLite database. Only the server opens it. Migrations run in order at start, and
// `PRAGMA user_version` records how many have run.
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { defaults, type EntryStage, type Resolved, type Settings, type Stage } from './settings.ts'

export const MIGRATIONS = [
	`create table issues (
		id text primary key,
		title text not null,
		body text,
		kind text check (kind in ('bug', 'feature')),
		repo text not null,
		root text not null,
		source text,
		thread_link text,
		settings text not null,
		config_error text,
		state text not null default 'open' check (state in ('open', 'shipped', 'closed')),
		outcome text,
		deploy text check (deploy in ('verified', 'unverified', 'none')),
		summary text,
		report text,
		pr_url text,
		nudges integer not null default 0,
		nudged_at integer,
		created_at integer not null,
		updated_at integer not null,
		closed_at integer
	);
	create index issues_source on issues (repo, source);
	create table runs (
		id text primary key,
		issue_id text not null references issues(id) on delete cascade,
		stage text not null check (stage in ('research', 'plan', 'implement', 'review', 'land')),
		subject text check (subject in ('plan', 'pr')),
		thread_id text,
		provider text,
		model text,
		options text,
		state text not null default 'running' check (state in ('running', 'done', 'failed')),
		summary text,
		started_at integer not null,
		ended_at integer
	);
	create index runs_issue on runs (issue_id);
	create table events (
		id integer primary key autoincrement,
		issue_id text not null references issues(id) on delete cascade,
		run_id text references runs(id) on delete cascade,
		at integer not null,
		kind text not null,
		text text not null
	);
	create index events_issue on events (issue_id, id);
	create table decisions (
		id text primary key,
		issue_id text not null references issues(id) on delete cascade,
		kind text not null check (kind in ('plan', 'question', 'blocked', 'merge')),
		provisional integer not null default 0,
		question text not null,
		body text,
		recommendation text not null,
		options text,
		answer text,
		answered_via text check (answered_via in ('page', 'thread')),
		delivery text check (delivery in ('held', 'sending', 'sent', 'failed')),
		asked_at integer not null,
		answered_at integer
	);
	create index decisions_issue on decisions (issue_id);
	create table settings (
		scope text primary key,
		value text not null
	);`,
	// One item is one open issue: close the duplicates an earlier race let in, keeping the oldest, so the
	// unique index can be built. Then the review on GitHub, waiting, checked results and the findings ledger.
	`update issues set state = 'closed', outcome = 'duplicate', closed_at = updated_at,
		summary = coalesce(summary, 'Closed as a duplicate of an older open issue for the same item')
		where state = 'open' and source is not null and exists (
			select 1 from issues o where o.repo = issues.repo and o.source = issues.source and o.state = 'open'
			and (o.created_at < issues.created_at or (o.created_at = issues.created_at and o.rowid < issues.rowid)));
	create unique index issues_open_source on issues (repo, source) where state = 'open' and source is not null;
	alter table issues add column pr_state text;
	alter table issues add column pr_read_error text;
	alter table issues add column pr_synced_by_thread integer;
	alter table issues add column pr_pokes integer not null default 0;
	alter table issues add column pr_poked_at integer;
	alter table issues add column waiting_on text check (waiting_on in ('checks', 'bots', 'review', 'merge', 'deploy'));
	alter table issues add column waiting_note text;
	alter table issues add column waiting_since integer;
	alter table issues add column thread_missing integer not null default 0;
	alter table issues add column risk_head text;
	alter table issues add column risk_rule text;
	alter table issues add column merge_cap text check (merge_cap in ('ask', 'never'));
	alter table runs add column result text;
	alter table runs add column head text;
	alter table decisions add column head text;
	alter table decisions add column round integer;
	create table pr_items (
		id text primary key,
		issue_id text not null references issues(id) on delete cascade,
		kind text not null check (kind in ('thread', 'review', 'comment')),
		path text,
		line integer,
		url text not null,
		state text not null,
		commit_sha text,
		truncated integer not null default 0,
		created_at integer not null,
		handled text check (handled in ('fixed', 'declined', 'answered', 'ignored')),
		handled_commit text,
		handled_note text,
		handled_at integer,
		seen_at integer
	);
	create index pr_items_issue on pr_items (issue_id);
	create table pr_comments (
		id text primary key,
		item_id text not null references pr_items(id) on delete cascade,
		author text not null,
		author_kind text not null check (author_kind in ('person', 'bot')),
		association text not null,
		trusted integer not null,
		by_factory integer not null default 0,
		body text not null,
		created_at integer not null,
		edited_at integer
	);
	create index pr_comments_item on pr_comments (item_id);
	create table pr_written (
		id text primary key,
		issue_id text not null references issues(id) on delete cascade
	);
	create table pr_rounds (
		issue_id text not null references issues(id) on delete cascade,
		n integer not null,
		started_at integer not null,
		start_head text not null,
		last_head text not null,
		pushes integer not null default 0,
		ended_at integer,
		primary key (issue_id, n)
	);
	create table findings (
		id text primary key,
		issue_id text not null references issues(id) on delete cascade,
		run_id text not null references runs(id) on delete cascade,
		subject text not null check (subject in ('plan', 'pr')),
		severity text not null check (severity in ('important', 'nit', 'pre-existing')),
		file text,
		line integer,
		title text,
		text text not null,
		outcome text check (outcome in ('fixed', 'declined', 'upheld', 'filed')),
		outcome_note text,
		outcome_run text references runs(id)
	);
	create index findings_issue on findings (issue_id);`,
	// What a reviewer looks at: the screenshots and videos of the change, and the dev environment to try it in.
	`alter table issues add column preview text;
	create table evidence (
		id text primary key,
		issue_id text not null references issues(id) on delete cascade,
		kind text not null check (kind in ('image', 'video')),
		title text not null,
		label text check (label in ('before', 'after')),
		note text,
		file text not null,
		poster text,
		clip text,
		bytes integer not null,
		head text,
		published text,
		created_at integer not null
	);
	create index evidence_issue on evidence (issue_id);`,
	// An issue can start from a PR that already exists, which it reviews or builds on.
	`alter table issues add column pr_taken text;`,
	// A stage stopped by its provider's usage limit waits for the reset instead of asking the user, and every
	// message the service gives a thread is checked until it shows in the thread.
	`alter table issues add column limit_until integer;
	alter table issues add column limit_note text;
	create table sends (
		id integer primary key autoincrement,
		issue_id text not null references issues(id) on delete cascade,
		at integer not null,
		kind text not null,
		head text not null,
		arrived_at integer,
		flagged_at integer
	);
	create index sends_open on sends (issue_id) where arrived_at is null;`,
	// The webhook's outbox: each post waits here until the receiver takes it. An issue's posts outlive it, since
	// they may still be on their way when it closes.
	`create table webhook_deliveries (
		id text primary key,
		event text not null,
		issue_id text,
		payload text not null,
		attempts integer not null default 0,
		next_at integer not null,
		state text not null default 'pending' check (state in ('pending', 'sent', 'failed')),
		last_status integer,
		last_error text,
		created_at integer not null,
		sent_at integer
	);
	create index webhook_deliveries_due on webhook_deliveries (next_at) where state = 'pending';`,
	// Who answered a decision held for the thread: the page, or an agent through the MCP server.
	`alter table decisions add column answered_from text;`,
	// A later revision can supersede an open question, and a person approving a plan can opt into auto-ship once CI and reviews pass.
	`alter table decisions add column superseded_by text;
	alter table issues add column auto_ship integer not null default 0;`,
	// The PR's overview page (the summarize-pr skill's page) and the head it was written for.
	`alter table issues add column overview_head text;
	alter table issues add column overview_at integer;`,
	// A thread can ask to be woken at a time for any wait, not only a usage limit's reset, and new comments on
	// the item the issue came from reach the thread.
	`alter table issues rename column limit_until to wake_at;
	alter table issues add column source_seen integer;`,
	// What the service tells the webhook, kept whether or not a webhook is set, so an MCP client can read it as
	// events. An issue's notices outlive it, as its webhook posts do.
	`create table notices (
		id integer primary key autoincrement,
		event text not null,
		issue_id text,
		at integer not null,
		payload text not null
	);
	create index notices_event on notices (event, id);`,
	// The review pipeline: an issue that reviews someone else's PR, each round's saved review (counts only, the
	// findings live on GitHub), and the PRs the user skipped until they are requested again.
	`alter table issues add column pipeline text not null default 'build' check (pipeline in ('build', 'review'));
	alter table issues add column round_started_at integer;
	create table pr_reviews (
		id text primary key,
		issue_id text not null references issues(id) on delete cascade,
		round integer not null,
		head text not null,
		since text,
		review_id integer,
		review_url text,
		login text not null,
		recommend text not null check (recommend in ('approve', 'request-changes', 'comment')),
		blocking integer not null,
		comments integer not null,
		state text not null check (state in ('pending', 'submitted', 'discarded', 'chat')),
		submitted_as text check (submitted_as in ('APPROVED', 'CHANGES_REQUESTED', 'COMMENTED')),
		created_at integer not null,
		submitted_at integer,
		head_seen text,
		head_seen_at integer,
		told_head text,
		woke_for text,
		unique (issue_id, round)
	);
	create index pr_reviews_issue on pr_reviews (issue_id);
	create table review_skips (
		repo text not null,
		pr integer not null,
		at integer not null,
		primary key (repo, pr)
	);`,
	// Plan findings that were followed by a newer completed plan run were already addressed in that revision.
	`update findings
	set outcome = 'fixed',
		outcome_note = 'Addressed in revised plan',
		outcome_run = (
			select p.id from runs p
			where p.issue_id = findings.issue_id
				and p.stage = 'plan'
				and p.state = 'done'
				and p.rowid > (select r.rowid from runs r where r.id = findings.run_id)
			order by p.rowid desc
			limit 1
		)
	where subject = 'plan'
		and outcome is null
		and exists (
			select 1 from runs p
			where p.issue_id = findings.issue_id
				and p.stage = 'plan'
				and p.state = 'done'
				and p.rowid > (select r.rowid from runs r where r.id = findings.run_id)
		);`,
	// Fingerprint of a review round's PR diff against its base branch, so pure stack rebases do not wake a redundant re-review.
	`alter table pr_reviews add column diff_hash text;`,
	// One review issue can track a whole stack of PRs in one thread: store the ordered stack on `issues` and key
	// `pr_reviews` by (issue_id, pr_url, round) so each PR in the stack keeps its own rounds and pending review.
	`alter table issues add column pr_stack text;
	create table pr_reviews_new (
		id text primary key,
		issue_id text not null references issues(id) on delete cascade,
		pr_url text not null,
		round integer not null,
		head text not null,
		since text,
		review_id integer,
		review_url text,
		login text not null,
		recommend text not null check (recommend in ('approve', 'request-changes', 'comment')),
		blocking integer not null,
		comments integer not null,
		state text not null check (state in ('pending', 'submitted', 'discarded', 'chat')),
		submitted_as text check (submitted_as in ('APPROVED', 'CHANGES_REQUESTED', 'COMMENTED')),
		created_at integer not null,
		submitted_at integer,
		head_seen text,
		head_seen_at integer,
		told_head text,
		woke_for text,
		diff_hash text,
		unique (issue_id, pr_url, round)
	);
	insert into pr_reviews_new (
		id, issue_id, pr_url, round, head, since, review_id, review_url, login, recommend, blocking, comments,
		state, submitted_as, created_at, submitted_at, head_seen, head_seen_at, told_head, woke_for, diff_hash
	)
	select
		r.id, r.issue_id, coalesce((select i.pr_url from issues i where i.id = r.issue_id), ''),
		r.round, r.head, r.since, r.review_id, r.review_url, r.login, r.recommend, r.blocking, r.comments,
		r.state, r.submitted_as, r.created_at, r.submitted_at, r.head_seen, r.head_seen_at, r.told_head, r.woke_for, r.diff_hash
	from pr_reviews r;
	drop table pr_reviews;
	alter table pr_reviews_new rename to pr_reviews;
	create index pr_reviews_issue on pr_reviews (issue_id);`,
	// The merged or closed state the thread has seen, so the service tells it of each one once.
	`alter table issues add column pr_end_known text;`,
	// Last good external-source snapshot for Factory Cockpit warm restarts (4 rows max: github, linear, t3, agentgate).
	`create table cockpit_cache (
		source text primary key,
		fetched_at integer not null,
		payload_json text not null
	);`,
	// Cockpit inbox acknowledgements and post-merge wrap-up dismissals.
	`create table cockpit_acks (
		item_id text primary key,
		pr_alias text,
		kind text not null check (kind in ('inbox', 'wrapup')),
		at integer not null
	);
	create index cockpit_acks_pr on cockpit_acks (pr_alias);`,
	// Cockpit snoozed Work Items and review queue entries, keyed by alias for stable join survival.
	`create table cockpit_snoozes (
		alias_key text primary key,
		group_id text not null,
		original_bucket text not null,
		snoozed_at integer not null,
		until_at integer,
		wake_on_activity integer not null default 1,
		wake_snapshot_json text not null,
		preset_label text not null,
		note text,
		woke_at integer,
		woke_reason text,
		dismissed_woke_at integer
	);
	create index cockpit_snoozes_group on cockpit_snoozes (group_id);`,
	// Cached AI Standup item digests and daily headlines.
	`create table cockpit_digests (
		item_key text primary key,
		fingerprint text not null,
		digest_json text not null,
		updated_at integer not null
	);
	create table cockpit_headlines (
		scope_key text not null,
		window_key text not null,
		headline text not null,
		generated_at integer not null,
		primary key (scope_key, window_key)
	);`,
	// One short note per piece of work, written on the Cockpit page or by the issue's factory thread. Keyed by alias like
	// snoozes, so the note stays on the work when it gains a PR or a Linear issue.
	`create table cockpit_notes (
		alias_key text primary key,
		group_id text not null,
		body text not null,
		updated_at integer not null,
		updated_by text not null check (updated_by in ('you', 'thread'))
	);
	create index cockpit_notes_group on cockpit_notes (group_id);`,
	// The Cockpit's Following: threads the person takes part in but does not own. What is new on one is worked out
	// from the thread itself against `seen_at` and his own last activity, never from GitHub's read state.
	// `muted_at` is an unfollow kept as a tombstone, so finding the thread again does not bring it back.
	`create table cockpit_follows (
		alias_key text primary key,
		source text not null check (source in ('github', 'linear')),
		node_id text,
		url text not null,
		via text not null check (via in ('commented', 'reviewed', 'mentioned', 'subscribed', 'manual')),
		followed_at integer not null,
		seen_at integer not null default 0,
		seen_head_oid text,
		pushed_event_at integer not null default 0,
		muted_at integer,
		closed_seen_at integer
	);`,
	// The stage a thread the user handed to the factory midway joins at, so the issue reads at that stage until its
	// first run, and the orchestrator finds it in `factory status` after a summary.
	`alter table issues add column entry_stage text check (entry_stage in ('research', 'plan', 'implement', 'review'));`,
	// Indexes on hot query, join, and pruning columns across board, cockpit, dashboard, evidence, and retention sweeps.
	`create index if not exists idx_issues_state_closed on issues (state, closed_at);
	create index if not exists idx_issues_repo_created on issues (repo, created_at);
	create index if not exists idx_runs_thread on runs (thread_id);
	create index if not exists idx_runs_state_ended on runs (state, ended_at);
	create index if not exists idx_evidence_file on evidence (file);
	create index if not exists idx_evidence_poster on evidence (poster);
	create index if not exists idx_evidence_clip on evidence (clip);
	create index if not exists idx_events_run on events (run_id);
	create index if not exists idx_pr_written_issue on pr_written (issue_id);
	create index if not exists idx_webhook_deliveries_created on webhook_deliveries (created_at);
	create index if not exists idx_decisions_answered on decisions (answered_at);
	create index if not exists idx_notices_at on notices (at);`,
	// Private notes for the human reviewer (domain/direction checks, unverified assumptions) shown in the review drawer, never posted to GitHub.
	`alter table pr_reviews add column reviewer_notes text;`,
	// Standing rulings remembered from decision answers or added by hand. Applied to every brief for the
	// repository (whatever its settings store), with optional expiry.
	`create table rulings (
		id text primary key,
		repo text not null,
		text text not null,
		decision_id text,
		created_at integer not null,
		expires_at integer,
		expired_at integer
	);
	create index idx_rulings_repo on rulings (repo, expired_at);`,
	// A PR can close before the service reaches its thread. Keep the GitHub state and the user's follow-up
	// separate from wake delivery, including close messages sent by older versions.
	`alter table pr_reviews add column closed_as text check (closed_as in ('merged', 'closed'));
	alter table pr_reviews add column followup_handled_at integer;
	update pr_reviews set closed_as = substr(woke_for, 7) where woke_for in ('close:merged', 'close:closed');`,
	// Widen the two checks in place. Replacing the issues table would cascade to runs, decisions and reviews.
	`alter table issues rename column pipeline to old_pipeline;
	alter table issues rename column waiting_on to old_wait;
	alter table issues add column pipeline text not null default 'build' check (pipeline in ('build', 'review', 'resolve'));
	alter table issues add column waiting_on text check (waiting_on in ('checks', 'bots', 'review', 'merge', 'deploy', 'reply'));
	update issues set pipeline = old_pipeline, waiting_on = old_wait;
	alter table issues drop column old_pipeline;
	alter table issues drop column old_wait;`,
	// Keep the next timer on issues for existing consumers. Each resolution can wait for several parties.
	`alter table decisions add column ticket_revision integer;
	alter table decisions add column pr_url text;
	alter table decisions add column evidence_digest text;
	alter table decisions add column proposal_digest text;
	alter table decisions add column proposal_text text;
	update decisions set ticket_revision = 0, evidence_digest = ''
		where issue_id in (select id from issues where pipeline = 'resolve')
		and answer is null and superseded_by is null;
	create table ticket_waits (
		issue_id text references issues(id) on delete cascade, kind text not null,
		note text, since integer not null, until integer, notified integer,
		primary key (issue_id, kind)
	);
	insert into ticket_waits (issue_id,kind,note,since,until)
		select id, coalesce(waiting_on, 'limit'), coalesce(waiting_note, limit_note), coalesce(waiting_since, updated_at), wake_at
		from issues where pipeline = 'resolve' and state = 'open' and (waiting_on is not null or wake_at is not null);
	create table ticket_facts (
		issue_id text primary key references issues(id) on delete cascade,
		revision integer not null, changed_at integer not null, facts text not null
	);
	create table ticket_receipts (
		issue_id text references issues(id) on delete cascade, source_id text not null, mirror_id text, approval_id text, digest text not null,
		checked_at integer not null, result text not null
	);
	create index ticket_receipt_by_issue on ticket_receipts(issue_id);`,
	// Durable T3 Workflow ownership per issue: active run id and current wait name for signalling.
	`alter table issues add column workflow_run_id text;
	alter table issues add column workflow_wait text;`,
	`create table ticket_actions (
		issue_id text not null references issues(id) on delete cascade,
		kind text not null, source text not null, digest text not null,
		primary key (issue_id, kind, source)
	);`
]

export const MAX_EVENT = 2000
const RETENTION_DAYS = 90
const NOTICE_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

/** Reads a raw string value from the `settings` key-value table, or null when absent. */
function readSetting(db: Database, scope: string): string | null {
	const row = db.query('select value from settings where scope = $scope').get({ scope }) as { value: string } | null
	return row ? row.value : null
}

/** Writes a raw string value into `settings`, or deletes the row when `value` is null. */
function writeSetting(db: Database, scope: string, value: string | null) {
	if (value === null) {
		db.query('delete from settings where scope = $scope').run({ scope })
	} else {
		db.query('insert into settings (scope, value) values ($scope, $value) on conflict (scope) do update set value = $value').run({
			scope,
			value
		})
	}
}

/** Reads and parses a JSON setting, returning null when absent (or invalid JSON when `safe` is true). */
export function readJsonSetting<T>(db: Database, scope: string, safe = false): T | null {
	const raw = readSetting(db, scope)
	if (raw === null) return null
	if (!safe) return JSON.parse(raw) as T
	try {
		return JSON.parse(raw) as T
	} catch {
		return null
	}
}

/** Serializes and stores a JSON setting, or deletes the row when `value` is null. */
export function writeJsonSetting(db: Database, scope: string, value: unknown) {
	writeSetting(db, scope, value === null ? null : JSON.stringify(value))
}

/** The highest row id pruning deleted from a table, so an event cursor below it knows it may have missed rows. */
export function prunedThrough(db: Database, table: 'events' | 'notices') {
	const raw = readSetting(db, `pruned:${table}`)
	return raw !== null ? Number(raw) : 0
}

function deleteRows(db: Database, table: 'events' | 'notices', where: string, params: Record<string, number>) {
	const top = db.query(`select max(id) as n from ${table} where ${where}`).get(params) as { n: number | null }
	if (top.n === null) return
	db.query(`delete from ${table} where ${where}`).run(params)
	if (top.n > prunedThrough(db, table)) writeSetting(db, `pruned:${table}`, String(top.n))
}

export type IssueRow = {
	id: string
	title: string
	body: string | null
	kind: 'bug' | 'feature' | null
	repo: string
	root: string
	source: string | null
	thread_link: string | null
	settings: string
	config_error: string | null
	state: 'open' | 'shipped' | 'closed'
	outcome: string | null
	deploy: string | null
	summary: string | null
	report: string | null
	pr_url: string | null
	nudges: number
	nudged_at: number | null
	created_at: number
	updated_at: number
	closed_at: number | null
	pr_state: string | null
	pr_read_error: string | null
	pr_synced_by_thread: number | null
	pr_pokes: number
	pr_poked_at: number | null
	pr_end_known: 'merged' | 'closed' | null
	waiting_on: 'checks' | 'bots' | 'review' | 'merge' | 'deploy' | 'reply' | null
	waiting_note: string | null
	waiting_since: number | null
	thread_missing: number
	risk_head: string | null
	risk_rule: string | null
	merge_cap: 'ask' | 'never' | null
	/** The dev environment a reviewer tries the change in, as JSON (`Preview` in evidence.ts). */
	preview: string | null
	/** The PR the issue started from, as JSON (`TakenPr` in takein.ts); null when the factory opens the PR. */
	pr_taken: string | null
	/** When the service wakes the thread: a usage limit's reset (with `waiting_on` null), or the time the thread
	 * set to check again on what it waits on. */
	wake_at: number | null
	limit_note: string | null
	/** Set by the user on plan approval to skip the final merge confirmation once CI and reviews pass. */
	auto_ship: number
	/** The PR head the stored overview page shows; null when no overview was written. */
	overview_head: string | null
	overview_at: number | null
	/** The newest comment on the source item the thread has been given; null means none since the issue started. */
	source_seen: number | null
	pipeline: Pipeline
	/** When the running review round started; null between rounds. */
	round_started_at: number | null
	/** Ordered PR stack tracked by one review thread, as JSON (`StackEntry[]`); null for a single-PR issue. */
	pr_stack?: string | null
	/** The stage a thread handed to the factory midway joins at; null for an issue the factory started. */
	entry_stage?: EntryStage | null
	/** Active T3 Workflow run owning this issue, and its open wait name for signalling. */
	workflow_run_id?: string | null
	workflow_wait?: string | null
}

/** One PR inside a single-thread stack review issue, ordered bottom-up (merge order). */
export type StackEntry = {
	number: number
	url: string
	title: string
	baseRef: string
	headRef: string
	state: 'open' | 'merged' | 'closed'
}

export type Pipeline = 'build' | 'review' | 'resolve'

type Recommend = 'approve' | 'request-changes' | 'comment'
type ReviewState = 'pending' | 'submitted' | 'discarded' | 'chat'
type SubmittedAs = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED'

/** One round of a review issue: the review it saved on GitHub, counted but not copied. */
export type PrReviewRow = {
	id: string
	issue_id: string
	/** The PR this round belongs to (equals `issues.pr_url` for a single-PR issue, or a stack member's URL). */
	pr_url: string
	round: number
	/** The head the round's findings were confirmed against. */
	head: string
	/** The previous round's head; null for round 1 or after a force push. */
	since: string | null
	/** GitHub's REST review id; null for a round answered in chat. */
	review_id: number | null
	review_url: string | null
	/** The thread's gh login that saved the review. */
	login: string
	recommend: Recommend
	blocking: number
	comments: number
	state: ReviewState
	submitted_as: SubmittedAs | null
	created_at: number
	/** GitHub's submit time, not when the service noticed. */
	submitted_at: number | null
	/** A newer head the service saw, and when it first saw it. */
	head_seen: string | null
	head_seen_at: number | null
	/** The head the thread was last told about while this round was pending. */
	told_head: string | null
	/** Trigger already delivered to the thread. */
	woke_for: string | null
	/** The single PR's observed state. For stacks each layer already has its own state. */
	closed_as: 'merged' | 'closed' | null
	/** The user dealt with unposted findings after merge. The draft's actual verdict stays unchanged. */
	followup_handled_at: number | null
	/** Normalized hash of the PR diff against its base branch when this round was saved; null if unavailable. */
	diff_hash?: string | null
	/** Private notes for the human reviewer (Needs your eyes), shown in the review drawer and never posted to GitHub. */
	reviewer_notes?: string | null
}

export type PrReview = {
	id: string
	issueId: string
	prUrl: string
	round: number
	head: string
	since: string | null
	reviewId: number | null
	reviewUrl: string | null
	login: string
	recommend: Recommend
	blocking: number
	comments: number
	state: ReviewState
	submittedAs: SubmittedAs | null
	createdAt: number
	submittedAt: number | null
	/** A newer head the service saw on the PR since this round's head. */
	headSeen: string | null
	closedAs?: 'closed' | 'merged'
	/** True when this discarded round is actively being redone by the thread or workflow. */
	redoing?: boolean
	/** Private notes for the human reviewer, shown in the review drawer and never posted to GitHub. */
	reviewerNotes: string | null
}

/** A round as the page and API show it, without the service's own wake bookkeeping. */
export const publicPrReview = (row: PrReviewRow): PrReview => ({
	id: row.id,
	issueId: row.issue_id,
	prUrl: row.pr_url,
	round: row.round,
	head: row.head,
	since: row.since,
	reviewId: row.review_id,
	reviewUrl: row.review_url,
	login: row.login,
	recommend: row.recommend,
	blocking: row.blocking,
	comments: row.comments,
	state: row.state,
	submittedAs: row.submitted_as,
	createdAt: row.created_at,
	submittedAt: row.submitted_at,
	headSeen: row.head_seen && row.head_seen !== row.head ? row.head_seen : null,
	closedAs: row.closed_as ?? undefined,
	...(row.state === 'discarded' && (row.woke_for ?? '').split('|').includes('redo') ? { redoing: true } : {}),
	reviewerNotes: row.reviewer_notes ?? null
})

/** A message the service gave a thread, until it shows in the thread's messages. */
export type SendRow = {
	id: number
	issue_id: string
	at: number
	kind: string
	/** The message's start, which is how it is found in the thread. */
	head: string
	arrived_at: number | null
	/** When the page was told it has not arrived. */
	flagged_at: number | null
}

/** One screenshot or video of the change. `file`, `poster` and `clip` are names in the issue's evidence folder. */
export type EvidenceRow = {
	id: string
	issue_id: string
	kind: 'image' | 'video'
	title: string
	label: 'before' | 'after' | null
	note: string | null
	file: string
	/** A still frame of a video. */
	poster: string | null
	/** A short GIF of a video, which GitHub shows inline where it cannot play an mp4. */
	clip: string | null
	bytes: number
	/** The commit the capture shows. */
	head: string | null
	/** Where it is on GitHub once pushed, as JSON `{ base, commit, files }`. */
	published: string | null
	created_at: number
}

export type ItemRow = {
	id: string
	issue_id: string
	kind: 'thread' | 'review' | 'comment'
	path: string | null
	line: number | null
	url: string
	state: string
	commit_sha: string | null
	truncated: number
	created_at: number
	handled: 'fixed' | 'declined' | 'answered' | 'ignored' | null
	handled_commit: string | null
	handled_note: string | null
	handled_at: number | null
	seen_at: number | null
}

export type CommentRow = {
	id: string
	item_id: string
	author: string
	author_kind: 'person' | 'bot'
	association: string
	trusted: number
	by_factory: number
	body: string
	created_at: number
	edited_at: number | null
}

export type RoundRow = {
	issue_id: string
	n: number
	started_at: number
	start_head: string
	last_head: string
	pushes: number
	ended_at: number | null
}

export type FindingRow = {
	id: string
	issue_id: string
	run_id: string
	subject: 'plan' | 'pr'
	severity: 'important' | 'nit' | 'pre-existing'
	file: string | null
	line: number | null
	title: string | null
	text: string
	outcome: 'fixed' | 'declined' | 'upheld' | 'filed' | null
	outcome_note: string | null
	outcome_run: string | null
}

export type RunRow = {
	id: string
	issue_id: string
	stage: Stage
	subject: 'plan' | 'pr' | null
	thread_id: string | null
	provider: string | null
	model: string | null
	options: string | null
	state: 'running' | 'done' | 'failed'
	summary: string | null
	started_at: number
	ended_at: number | null
	result: string | null
	head: string | null
}

export type DecisionRow = {
	id: string
	issue_id: string
	kind: 'plan' | 'question' | 'blocked' | 'merge'
	provisional: number
	question: string
	body: string | null
	recommendation: string
	options: string | null
	answer: string | null
	answered_via: 'page' | 'thread' | null
	delivery: 'held' | 'sending' | 'sent' | 'failed' | null
	asked_at: number
	answered_at: number | null
	head: string | null
	round: number | null
	/** `mcp` for an answer an agent gave through the MCP server; null for the page or the thread. */
	answered_from: string | null
	ticket_revision?: number | null
	pr_url?: string | null
	evidence_digest?: string | null
	proposal_digest?: string | null
	proposal_text?: string | null
	/** Another decision that replaced this open question before it was answered. */
	superseded_by: string | null
}

export type EventRow = { id: number; issue_id: string; run_id: string | null; at: number; kind: string; text: string }

export type RulingRow = {
	id: string
	repo: string
	text: string
	decision_id: string | null
	created_at: number
	expires_at: number | null
	expired_at: number | null
}

export const randomId = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`

export function openDatabase(home: string, migrations = MIGRATIONS) {
	mkdirSync(home, { recursive: true })
	const db = new Database(join(home, 'factory.db'), { create: true, strict: true })
	db.run('pragma journal_mode = wal')
	db.run('pragma synchronous = normal')
	db.run('pragma temp_store = memory')
	db.run('pragma cache_size = -16000')
	db.run('pragma foreign_keys = on')
	db.run('pragma busy_timeout = 5000')
	const current = (db.query('pragma user_version').get() as { user_version: number }).user_version
	for (let i = current; i < migrations.length; i++) {
		db.transaction(() => {
			db.run(migrations[i] as string)
			db.run(`pragma user_version = ${i + 1}`)
		})()
	}
	return db
}

/** Answers that were being sent when the server stopped may or may not have arrived: offer them again. */
export function settleDeliveries(db: Database) {
	db.run(`update decisions set delivery = 'failed' where delivery = 'sending'`)
}

/** Drops the timeline of issues closed long ago. The issue row stays, so its source is still known. */
export function pruneOld(db: Database, now = Date.now()) {
	const before = now - RETENTION_DAYS * DAY_MS
	const old = `select id from issues where state != 'open' and closed_at < $before`
	db.transaction(() => {
		deleteRows(db, 'events', `issue_id in (${old})`, { before })
		deleteRows(db, 'notices', 'at < $at', { at: now - NOTICE_DAYS * DAY_MS })
		db.query(`delete from decisions where issue_id in (${old})`).run({ before })
		db.query(`delete from settings where scope in (select 'ninja:comments:' || id from issues where state != 'open' and closed_at < $before)`).run({ before })
		// The issue row stays, so its foreign key cascade never fires: each table is cleared by hand.
		for (const table of ['pr_items', 'pr_written', 'pr_rounds', 'pr_reviews', 'findings', 'evidence', 'sends']) {
			db.query(`delete from ${table} where issue_id in (${old})`).run({ before })
		}
		db.query(`delete from runs where issue_id in (${old})`).run({ before })
		// The server deletes the overview files that no issue points to any more.
		db.query(`update issues set overview_head = null, overview_at = null where id in (${old})`).run({ before })
	})()
}

/** An issue's settings as stored at start, with the default of every key added since, so a new key never
 * breaks an issue that started before it existed. */
export function parseResolved(issue: IssueRow): Resolved {
	const stored = JSON.parse(issue.settings) as Partial<Resolved>
	const base = structuredClone(defaults)
	const storedSettings = stored.settings ?? ({} as Partial<Settings>)
	const settings = { ...base, ...storedSettings } as Settings
	settings.stages = { ...base.stages, ...storedSettings.stages }
	settings.reviewPipeline = { ...base.reviewPipeline, ...storedSettings.reviewPipeline }
	settings.resolvePipeline = { orchestrator: settings.orchestrator, ...storedSettings.resolvePipeline }
	return { settings, sources: stored.sources ?? {} }
}

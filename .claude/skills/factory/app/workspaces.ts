// Machine-only named workspaces and Cockpit configuration stored in Factory's settings table.
// Pure validation and scope helpers; zero npm dependencies.
import { randomBytes } from 'node:crypto'

export type Workspace = {
	id: string
	name: string
	repos: string[]
	linearTeams: string[]
	linearOrg?: string
	requireLinearOnPr: boolean
	requireReviewToMerge: boolean
	standupTime: string
	standupTimezone: string
}

export type CockpitDigestConfig = {
	enabled: boolean
	model: string
	morningAuto: boolean
	maxItemsPerPass: number
}

/** Which news on a followed thread is posted to the updates webhook as a `follow` event: nothing, only what is
 * addressed to him (a tag, a reply, merged or closed on a thread he did not approve), or every unseen event. */
const FOLLOW_PUSH_MODES = ['off', 'direct', 'all'] as const
export type FollowPushMode = (typeof FOLLOW_PUSH_MODES)[number]

export type CockpitFollowingConfig = {
	push: FollowPushMode
}

export type CockpitConfig = {
	includeLinkedMachines: boolean
	maxThreadReadsPerPass: number
	digest: CockpitDigestConfig
	following: CockpitFollowingConfig
}

export type ScopeSpec =
	| { kind: 'all' }
	| { kind: 'workspace'; id: string }
	| { kind: 'repo'; repo: string }
	| { kind: 'repos'; repos: string[] }

const WORKSPACE_ID_RE = /^ws_[0-9a-f]{8}$/
export const REPO_SLUG_RE = /^[a-z0-9._-]+\/[a-z0-9._-]+$/i
const LINEAR_TEAM_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}$/
const LINEAR_ORG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i
const STANDUP_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const DIGEST_MODEL_RE = /^[a-z0-9][a-z0-9._:/-]{0,79}$/i

export const DEFAULT_COCKPIT_CONFIG: CockpitConfig = {
	includeLinkedMachines: true,
	maxThreadReadsPerPass: 15,
	digest: {
		enabled: false,
		model: 'claude-haiku-5-5',
		morningAuto: true,
		maxItemsPerPass: 12
	},
	following: {
		// Off until the person turns it on: the updates webhook may already take every event (`*`), and its receiver
		// should be checked with one real post before news on followed threads reaches it.
		push: 'off'
	}
}

function systemTimezone(): string {
	try {
		const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
		if (tz && isValidTimezone(tz)) return tz
	} catch {
		// Intl unavailable or misconfigured; default to UTC.
	}
	return 'UTC'
}

const validTzCache = new Map<string, boolean>()

export function isValidTimezone(tz: string): boolean {
	if (!tz || typeof tz !== 'string' || tz.length > 80 || /\s/.test(tz)) return false
	const cached = validTzCache.get(tz)
	if (cached !== undefined) return cached
	let ok = false
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: tz })
		ok = true
	} catch {
		// Invalid IANA timezone identifier.
		ok = false
	}
	if (validTzCache.size >= 256) {
		const oldest = validTzCache.keys().next().value
		if (oldest !== undefined) validTzCache.delete(oldest)
	}
	validTzCache.set(tz, ok)
	return ok
}

function createWorkspaceId(): string {
	return `ws_${randomBytes(4).toString('hex')}`
}

const SCOPE_WS_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/

/** Parses `""` -> all, `"ws:<id>"` -> workspace, `"<owner/name>"` -> repo, `"<a/b>,<c/d>"` -> repos. */
export function parseScope(raw: string | null | undefined): ScopeSpec {
	const value = typeof raw === 'string' ? raw.trim() : ''
	if (!value) return { kind: 'all' }
	if (value.startsWith('ws:')) {
		const id = value.slice(3).trim()
		if (id && SCOPE_WS_ID_RE.test(id)) return { kind: 'workspace', id }
		return { kind: 'all' }
	}
	if (value.includes(',')) {
		const seen = new Set<string>()
		for (const part of value.split(',')) {
			const slug = part.trim().toLowerCase()
			if (!slug) continue
			if (!REPO_SLUG_RE.test(slug)) return { kind: 'all' }
			seen.add(slug)
			if (seen.size > 100) return { kind: 'all' }
		}
		const repos = [...seen].sort()
		if (repos.length === 0) return { kind: 'all' }
		if (repos.length === 1) return { kind: 'repo', repo: repos[0]! }
		return { kind: 'repos', repos }
	}
	if (!REPO_SLUG_RE.test(value)) return { kind: 'all' }
	return { kind: 'repo', repo: value.toLowerCase() }
}

export function formatScope(spec: ScopeSpec): string {
	if (spec.kind === 'all') return ''
	if (spec.kind === 'workspace') return `ws:${spec.id}`
	if (spec.kind === 'repos') {
		const list = [...new Set(spec.repos.map((r) => r.trim().toLowerCase()).filter((r) => REPO_SLUG_RE.test(r)))].sort()
		return list.join(',')
	}
	return spec.repo.toLowerCase()
}

export function scopeRepos(spec: ScopeSpec, workspaces: Workspace[]): Set<string> | null {
	if (spec.kind === 'all') return null
	if (spec.kind === 'repo') return new Set([spec.repo.toLowerCase()])
	if (spec.kind === 'repos') return new Set(spec.repos.map((r) => r.toLowerCase()))
	const ws = workspaces.find((w) => w.id === spec.id)
	if (!ws) return new Set()
	return new Set(ws.repos.map((r) => r.toLowerCase()))
}

export function workspaceForScope(spec: ScopeSpec, workspaces: Workspace[]): Workspace | null {
	return spec.kind === 'workspace' ? (workspaces.find((w) => w.id === spec.id) ?? null) : null
}

export class WorkspaceValidationError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'WorkspaceValidationError'
	}
}

const bad = (message: string): never => {
	throw new WorkspaceValidationError(message)
}

/** Reads one field. `lenient` is for stored data: a list keeps its valid entries instead of refusing the whole list.
 * `base` is the value the field has now, which a nested object patches. */
type Field<T> = (raw: unknown, label: string, lenient: boolean, base: T) => T
type Fields<T> = { [K in keyof T]-?: Field<T[K]> }

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * `base` with every field `raw` gives replaced by its parsed value. Strict (a request) refuses unknown keys and a bad
 * value; lenient (a stored row) skips both, keeping the base's value.
 */
function patch<T extends object>(raw: unknown, base: T, fields: Fields<T>, label: string, lenient = false, prefix = ''): T {
	if (!isObject(raw)) return lenient ? base : bad(`${label} must be a JSON object`)
	if (!lenient) for (const key of Object.keys(raw)) if (!(key in fields)) bad(`${label}: unknown field '${key}'`)
	const out = { ...base }
	for (const key of Object.keys(fields) as (keyof T & string)[]) {
		if (raw[key] === undefined) continue
		try {
			out[key] = fields[key](raw[key], `${prefix}${key}`, lenient, base[key])
		} catch (error) {
			if (!lenient) throw error
		}
	}
	return out
}

const nested =
	<T extends object>(fields: Fields<T>): Field<T> =>
	(raw, label, lenient, base) =>
		patch(raw, base, fields, label, lenient, `${label}.`)

const bool: Field<boolean> = (raw, label) => (typeof raw === 'boolean' ? raw : bad(`${label} must be a boolean`))

const int =
	(min: number, max: number): Field<number> =>
	(raw, label) =>
		typeof raw === 'number' && Number.isInteger(raw) && raw >= min && raw <= max ? raw : bad(`${label} must be an integer from ${min} to ${max}`)

/** A list of unique entries, each normalized by `entry` (which throws on a bad one), at most `max` long. */
const list =
	(entry: (item: string) => string, what: string, max: number): Field<string[]> =>
	(raw, label, lenient) => {
		if (!Array.isArray(raw)) bad(`${label} must be an array of ${what}`)
		const out = new Set<string>()
		for (const item of raw as unknown[]) {
			try {
				out.add(typeof item === 'string' ? entry(item) : bad(`${label} entries must be strings`))
			} catch (error) {
				if (!lenient) throw error
			}
		}
		if (out.size > max) bad(`${label} can list at most ${max} ${what}`)
		return [...out]
	}

const WORKSPACE_FIELDS: Fields<Omit<Workspace, 'id'>> = {
	name: (raw) => {
		const name = typeof raw === 'string' ? raw.trim() : bad('name is required')
		return name.length >= 1 && name.length <= 60 ? name : bad('name must be 1 to 60 characters')
	},
	repos: list(
		(item) => {
			const slug = item.trim().toLowerCase()
			return REPO_SLUG_RE.test(slug) ? slug : bad(`invalid repo slug '${item}'; use owner/name`)
		},
		'repositories',
		100
	),
	linearTeams: list(
		(item) => {
			const key = item.trim().toUpperCase()
			return LINEAR_TEAM_KEY_RE.test(key) ? key : bad(`invalid Linear team key '${item}'; use uppercase letters/digits`)
		},
		'team keys',
		50
	),
	linearOrg: (raw) => {
		if (raw === null || raw === '') return undefined
		const org = typeof raw === 'string' ? raw.trim().toLowerCase() : bad('linearOrg must be a string')
		return !org ? undefined : LINEAR_ORG_RE.test(org) ? org : bad('linearOrg must be a valid Linear workspace slug')
	},
	requireLinearOnPr: bool,
	requireReviewToMerge: bool,
	standupTime: (raw) =>
		typeof raw === 'string' && STANDUP_TIME_RE.test(raw.trim()) ? raw.trim() : bad('standupTime must be HH:MM (24-hour clock)'),
	standupTimezone: (raw) =>
		typeof raw === 'string' && isValidTimezone(raw.trim()) ? raw.trim() : bad(`standupTimezone '${String(raw)}' is not a valid IANA timezone`)
}

const newWorkspaceBase = (): Omit<Workspace, 'id'> => ({
	name: '',
	repos: [],
	linearTeams: [],
	requireLinearOnPr: false,
	requireReviewToMerge: true,
	standupTime: '09:40',
	standupTimezone: systemTimezone()
})

/** A workspace without an unset linearOrg key, so stored JSON and API answers stay as they were. */
const tidy = ({ linearOrg, ...rest }: Workspace): Workspace => ({ ...rest, ...(linearOrg ? { linearOrg } : {}) }) as Workspace

function uniqueName(name: string, id: string | null, existing: Workspace[]) {
	if (existing.some((w) => w.id !== id && w.name.toLowerCase() === name.toLowerCase())) bad(`workspace '${name}' already exists`)
}

export function validateNewWorkspace(raw: unknown, existing: Workspace[]): Workspace {
	if (isObject(raw) && raw.name === undefined) bad('name is required')
	const fields = patch(raw, newWorkspaceBase(), WORKSPACE_FIELDS, 'workspace')
	uniqueName(fields.name, null, existing)
	let id = createWorkspaceId()
	while (existing.some((w) => w.id === id)) id = createWorkspaceId()
	return tidy({ id, ...fields })
}

export function validateWorkspacePatch(raw: unknown, current: Workspace, existing: Workspace[]): Workspace {
	const { id, ...base } = current
	const fields = patch(raw, base, WORKSPACE_FIELDS, 'workspace')
	uniqueName(fields.name, id, existing)
	return tidy({ id, ...fields })
}

/** Stored workspaces, read leniently: an entry without a valid id and name is skipped, a bad field keeps its default. */
export function normalizeWorkspaces(raw: unknown): Workspace[] {
	if (!Array.isArray(raw)) return []
	return raw.flatMap((entry) => {
		if (!isObject(entry) || typeof entry.id !== 'string' || !WORKSPACE_ID_RE.test(entry.id)) return []
		const fields = patch(entry, newWorkspaceBase(), WORKSPACE_FIELDS, 'workspace', true)
		return fields.name ? [tidy({ id: entry.id, ...fields })] : []
	})
}

const COCKPIT_FIELDS: Fields<CockpitConfig> = {
	includeLinkedMachines: bool,
	maxThreadReadsPerPass: int(0, 50),
	digest: nested<CockpitDigestConfig>({
		enabled: bool,
		model: (raw, label) =>
			typeof raw === 'string' && DIGEST_MODEL_RE.test(raw.trim()) ? raw.trim() : bad(`${label} must be a valid model identifier`),
		morningAuto: bool,
		maxItemsPerPass: int(1, 30)
	}),
	following: nested<CockpitFollowingConfig>({
		push: (raw, label) =>
			FOLLOW_PUSH_MODES.includes(raw as FollowPushMode) ? (raw as FollowPushMode) : bad(`${label} must be one of ${FOLLOW_PUSH_MODES.join(', ')}`)
	})
}

export const validateCockpitConfigPatch = (raw: unknown, current: CockpitConfig) => patch(raw, current, COCKPIT_FIELDS, 'cockpit config')

/** The stored Cockpit config, read leniently: a missing or bad field keeps its default. */
export const normalizeCockpitConfig = (raw: unknown) => patch(raw, structuredClone(DEFAULT_COCKPIT_CONFIG), COCKPIT_FIELDS, 'cockpit config', true)

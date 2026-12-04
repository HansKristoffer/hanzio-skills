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
export const FOLLOW_PUSH_MODES = ['off', 'direct', 'all'] as const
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

export type ScopeSpec = { kind: 'all' } | { kind: 'workspace'; id: string } | { kind: 'repo'; repo: string }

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

/** Parses `""` -> all, `"ws:<id>"` -> workspace, `"<owner/name>"` -> repo (preserving existing storage and embed format). */
export function parseScope(raw: string | null | undefined): ScopeSpec {
	const value = typeof raw === 'string' ? raw.trim() : ''
	if (!value) return { kind: 'all' }
	if (value.startsWith('ws:')) {
		const id = value.slice(3).trim()
		if (id && SCOPE_WS_ID_RE.test(id)) return { kind: 'workspace', id }
		return { kind: 'all' }
	}
	if (!REPO_SLUG_RE.test(value)) return { kind: 'all' }
	return { kind: 'repo', repo: value.toLowerCase() }
}

export function formatScope(spec: ScopeSpec): string {
	if (spec.kind === 'all') return ''
	if (spec.kind === 'workspace') return `ws:${spec.id}`
	return spec.repo.toLowerCase()
}

export function scopeRepos(spec: ScopeSpec, workspaces: Workspace[]): Set<string> | null {
	if (spec.kind === 'all') return null
	if (spec.kind === 'repo') return new Set([spec.repo.toLowerCase()])
	const ws = workspaces.find((w) => w.id === spec.id)
	if (!ws) return new Set()
	return new Set(ws.repos.map((r) => r.toLowerCase()))
}

export function workspaceForScope(spec: ScopeSpec, workspaces: Workspace[]): Workspace | null {
	return spec.kind === 'workspace' ? (workspaces.find((w) => w.id === spec.id) ?? null) : null
}

const WORKSPACE_KEYS = new Set([
	'name',
	'repos',
	'linearTeams',
	'linearOrg',
	'requireLinearOnPr',
	'requireReviewToMerge',
	'standupTime',
	'standupTimezone'
])

const CONFIG_KEYS = new Set(['includeLinkedMachines', 'maxThreadReadsPerPass', 'digest', 'following'])
const DIGEST_KEYS = new Set(['enabled', 'model', 'morningAuto', 'maxItemsPerPass'])
const FOLLOWING_KEYS = new Set(['push'])

export class WorkspaceValidationError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'WorkspaceValidationError'
	}
}

function assertObject(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new WorkspaceValidationError(`${label} must be a JSON object`)
	}
	return value as Record<string, unknown>
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: Set<string>, label: string) {
	for (const key of Object.keys(obj)) {
		if (!allowed.has(key)) throw new WorkspaceValidationError(`${label}: unknown field '${key}'`)
	}
}

function validateRepos(raw: unknown): string[] {
	if (!Array.isArray(raw)) throw new WorkspaceValidationError('repos must be an array of owner/name slugs')
	const seen = new Set<string>()
	const out: string[] = []
	for (const item of raw) {
		if (typeof item !== 'string') throw new WorkspaceValidationError('repos entries must be strings')
		const trimmed = item.trim().toLowerCase()
		if (!REPO_SLUG_RE.test(trimmed)) throw new WorkspaceValidationError(`invalid repo slug '${item}'; use owner/name`)
		if (!seen.has(trimmed)) {
			seen.add(trimmed)
			out.push(trimmed)
		}
	}
	if (out.length > 100) throw new WorkspaceValidationError('repos can list at most 100 repositories')
	return out
}

function validateLinearTeams(raw: unknown): string[] {
	if (!Array.isArray(raw)) throw new WorkspaceValidationError('linearTeams must be an array of team keys')
	const seen = new Set<string>()
	const out: string[] = []
	for (const item of raw) {
		if (typeof item !== 'string') throw new WorkspaceValidationError('linearTeams entries must be strings')
		const upper = item.trim().toUpperCase()
		if (!LINEAR_TEAM_KEY_RE.test(upper)) {
			throw new WorkspaceValidationError(`invalid Linear team key '${item}'; use uppercase letters/digits`)
		}
		if (!seen.has(upper)) {
			seen.add(upper)
			out.push(upper)
		}
	}
	if (out.length > 50) throw new WorkspaceValidationError('linearTeams can list at most 50 team keys')
	return out
}

function validateLinearOrg(raw: unknown): string | undefined {
	if (raw === undefined || raw === null || raw === '') return undefined
	if (typeof raw !== 'string') throw new WorkspaceValidationError('linearOrg must be a string')
	const trimmed = raw.trim().toLowerCase()
	if (!trimmed) return undefined
	if (!LINEAR_ORG_RE.test(trimmed)) throw new WorkspaceValidationError('linearOrg must be a valid Linear workspace slug')
	return trimmed
}

function validateName(raw: unknown): string {
	if (typeof raw !== 'string') throw new WorkspaceValidationError('name is required')
	const trimmed = raw.trim()
	if (trimmed.length < 1 || trimmed.length > 60) throw new WorkspaceValidationError('name must be 1 to 60 characters')
	return trimmed
}

function validateStandupTime(raw: unknown): string {
	if (typeof raw !== 'string' || !STANDUP_TIME_RE.test(raw.trim())) {
		throw new WorkspaceValidationError('standupTime must be HH:MM (24-hour clock)')
	}
	return raw.trim()
}

function validateStandupTimezone(raw: unknown): string {
	if (typeof raw !== 'string' || !isValidTimezone(raw.trim())) {
		throw new WorkspaceValidationError(`standupTimezone '${String(raw)}' is not a valid IANA timezone`)
	}
	return raw.trim()
}

function validateBool(raw: unknown, field: string): boolean {
	if (typeof raw !== 'boolean') throw new WorkspaceValidationError(`${field} must be a boolean`)
	return raw
}

function validateInt(raw: unknown, field: string, min: number, max: number): number {
	if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
		throw new WorkspaceValidationError(`${field} must be an integer from ${min} to ${max}`)
	}
	return raw
}

export function validateNewWorkspace(raw: unknown, existing: Workspace[]): Workspace {
	const obj = assertObject(raw, 'workspace')
	rejectUnknownKeys(obj, WORKSPACE_KEYS, 'workspace')
	const name = validateName(obj.name)
	if (existing.some((w) => w.name.toLowerCase() === name.toLowerCase())) {
		throw new WorkspaceValidationError(`workspace '${name}' already exists`)
	}
	const repos = obj.repos === undefined ? [] : validateRepos(obj.repos)
	const linearTeams = obj.linearTeams === undefined ? [] : validateLinearTeams(obj.linearTeams)
	const linearOrg = validateLinearOrg(obj.linearOrg)
	const requireLinearOnPr = obj.requireLinearOnPr === undefined ? false : validateBool(obj.requireLinearOnPr, 'requireLinearOnPr')
	const requireReviewToMerge = obj.requireReviewToMerge === undefined ? true : validateBool(obj.requireReviewToMerge, 'requireReviewToMerge')
	const standupTime = obj.standupTime === undefined ? '09:40' : validateStandupTime(obj.standupTime)
	const standupTimezone = obj.standupTimezone === undefined ? systemTimezone() : validateStandupTimezone(obj.standupTimezone)
	let id = createWorkspaceId()
	while (existing.some((w) => w.id === id)) id = createWorkspaceId()
	return {
		id,
		name,
		repos,
		linearTeams,
		...(linearOrg ? { linearOrg } : {}),
		requireLinearOnPr,
		requireReviewToMerge,
		standupTime,
		standupTimezone
	}
}

export function validateWorkspacePatch(raw: unknown, current: Workspace, existing: Workspace[]): Workspace {
	const obj = assertObject(raw, 'workspace')
	rejectUnknownKeys(obj, WORKSPACE_KEYS, 'workspace')
	const name = obj.name === undefined ? current.name : validateName(obj.name)
	if (existing.some((w) => w.id !== current.id && w.name.toLowerCase() === name.toLowerCase())) {
		throw new WorkspaceValidationError(`workspace '${name}' already exists`)
	}
	const repos = obj.repos === undefined ? current.repos : validateRepos(obj.repos)
	const linearTeams = obj.linearTeams === undefined ? current.linearTeams : validateLinearTeams(obj.linearTeams)
	const linearOrg = 'linearOrg' in obj ? validateLinearOrg(obj.linearOrg) : current.linearOrg
	const requireLinearOnPr = obj.requireLinearOnPr === undefined ? current.requireLinearOnPr : validateBool(obj.requireLinearOnPr, 'requireLinearOnPr')
	const requireReviewToMerge =
		obj.requireReviewToMerge === undefined ? current.requireReviewToMerge : validateBool(obj.requireReviewToMerge, 'requireReviewToMerge')
	const standupTime = obj.standupTime === undefined ? current.standupTime : validateStandupTime(obj.standupTime)
	const standupTimezone = obj.standupTimezone === undefined ? current.standupTimezone : validateStandupTimezone(obj.standupTimezone)
	return {
		id: current.id,
		name,
		repos,
		linearTeams,
		...(linearOrg ? { linearOrg } : {}),
		requireLinearOnPr,
		requireReviewToMerge,
		standupTime,
		standupTimezone
	}
}

export function validateCockpitConfigPatch(raw: unknown, current: CockpitConfig): CockpitConfig {
	const obj = assertObject(raw, 'cockpit config')
	rejectUnknownKeys(obj, CONFIG_KEYS, 'cockpit config')
	const includeLinkedMachines =
		obj.includeLinkedMachines === undefined ? current.includeLinkedMachines : validateBool(obj.includeLinkedMachines, 'includeLinkedMachines')
	const maxThreadReadsPerPass =
		obj.maxThreadReadsPerPass === undefined ? current.maxThreadReadsPerPass : validateInt(obj.maxThreadReadsPerPass, 'maxThreadReadsPerPass', 0, 50)

	let digest = current.digest
	if (obj.digest !== undefined) {
		const d = assertObject(obj.digest, 'digest')
		rejectUnknownKeys(d, DIGEST_KEYS, 'digest')
		const enabled = d.enabled === undefined ? current.digest.enabled : validateBool(d.enabled, 'digest.enabled')
		let model = current.digest.model
		if (d.model !== undefined) {
			if (typeof d.model !== 'string' || !DIGEST_MODEL_RE.test(d.model.trim())) {
				throw new WorkspaceValidationError('digest.model must be a valid model identifier')
			}
			model = d.model.trim()
		}
		const morningAuto = d.morningAuto === undefined ? current.digest.morningAuto : validateBool(d.morningAuto, 'digest.morningAuto')
		const maxItemsPerPass =
			d.maxItemsPerPass === undefined ? current.digest.maxItemsPerPass : validateInt(d.maxItemsPerPass, 'digest.maxItemsPerPass', 1, 30)
		digest = { enabled, model, morningAuto, maxItemsPerPass }
	}

	let following = current.following
	if (obj.following !== undefined) {
		const f = assertObject(obj.following, 'following')
		rejectUnknownKeys(f, FOLLOWING_KEYS, 'following')
		let push = current.following.push
		if (f.push !== undefined) {
			if (typeof f.push !== 'string' || !(FOLLOW_PUSH_MODES as readonly string[]).includes(f.push)) {
				throw new WorkspaceValidationError(`following.push must be one of ${FOLLOW_PUSH_MODES.join(', ')}`)
			}
			push = f.push as FollowPushMode
		}
		following = { push }
	}
	return { includeLinkedMachines, maxThreadReadsPerPass, digest, following }
}

/** Defensive normalization when reading stored JSON from SQLite settings. */
export function normalizeWorkspaces(raw: unknown): Workspace[] {
	if (!Array.isArray(raw)) return []
	const out: Workspace[] = []
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue
		const e = entry as Record<string, unknown>
		const id = typeof e.id === 'string' && WORKSPACE_ID_RE.test(e.id) ? e.id : null
		const name = typeof e.name === 'string' ? e.name.trim() : ''
		if (!id || !name) continue
		const repos = Array.isArray(e.repos)
			? [...new Set(e.repos.filter((r): r is string => typeof r === 'string' && REPO_SLUG_RE.test(r.trim())).map((r) => r.trim().toLowerCase()))]
			: []
		const linearTeams = Array.isArray(e.linearTeams)
			? [
					...new Set(
						e.linearTeams
							.filter((t): t is string => typeof t === 'string' && LINEAR_TEAM_KEY_RE.test(t.trim().toUpperCase()))
							.map((t) => t.trim().toUpperCase())
					)
				]
			: []
		const linearOrg = typeof e.linearOrg === 'string' && LINEAR_ORG_RE.test(e.linearOrg.trim()) ? e.linearOrg.trim().toLowerCase() : undefined
		const standupTime = typeof e.standupTime === 'string' && STANDUP_TIME_RE.test(e.standupTime.trim()) ? e.standupTime.trim() : '09:40'
		const standupTimezone =
			typeof e.standupTimezone === 'string' && isValidTimezone(e.standupTimezone.trim()) ? e.standupTimezone.trim() : systemTimezone()
		out.push({
			id,
			name: name.slice(0, 60),
			repos,
			linearTeams,
			...(linearOrg ? { linearOrg } : {}),
			requireLinearOnPr: e.requireLinearOnPr === true,
			requireReviewToMerge: e.requireReviewToMerge !== false,
			standupTime,
			standupTimezone
		})
	}
	return out
}

export function normalizeCockpitConfig(raw: unknown): CockpitConfig {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return structuredClone(DEFAULT_COCKPIT_CONFIG)
	const e = raw as Record<string, unknown>
	const d = e.digest && typeof e.digest === 'object' && !Array.isArray(e.digest) ? (e.digest as Record<string, unknown>) : {}
	const f = e.following && typeof e.following === 'object' && !Array.isArray(e.following) ? (e.following as Record<string, unknown>) : {}
	const clamp = (v: unknown, def: number, min: number, max: number) =>
		typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : def
	return {
		includeLinkedMachines: typeof e.includeLinkedMachines === 'boolean' ? e.includeLinkedMachines : DEFAULT_COCKPIT_CONFIG.includeLinkedMachines,
		maxThreadReadsPerPass: clamp(e.maxThreadReadsPerPass, DEFAULT_COCKPIT_CONFIG.maxThreadReadsPerPass, 0, 50),
		digest: {
			enabled: typeof d.enabled === 'boolean' ? d.enabled : DEFAULT_COCKPIT_CONFIG.digest.enabled,
			model:
				typeof d.model === 'string' && DIGEST_MODEL_RE.test(d.model.trim()) ? d.model.trim() : DEFAULT_COCKPIT_CONFIG.digest.model,
			morningAuto: typeof d.morningAuto === 'boolean' ? d.morningAuto : DEFAULT_COCKPIT_CONFIG.digest.morningAuto,
			maxItemsPerPass: clamp(d.maxItemsPerPass, DEFAULT_COCKPIT_CONFIG.digest.maxItemsPerPass, 1, 30)
		},
		following: {
			push: typeof f.push === 'string' && (FOLLOW_PUSH_MODES as readonly string[]).includes(f.push) ? (f.push as FollowPushMode) : DEFAULT_COCKPIT_CONFIG.following.push
		}
	}
}

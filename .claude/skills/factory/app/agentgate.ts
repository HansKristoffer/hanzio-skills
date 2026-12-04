// Optional local Agentgate daemon health reader. Never fails Cockpit when unreachable,
// never accepts URLs over HTTP config (loopback/env only), and never surfaces tokens or secrets.
import type { AgentgateAlert, AgentgateHealth } from './cockpit.ts'

export type { AgentgateAlert, AgentgateHealth }

export type AgentgateFetch = (input: string | URL, init?: RequestInit) => Promise<Response>

export type ReadAgentgateOptions = {
	url?: string | null
	fetcher?: AgentgateFetch
	timeoutMs?: number
	now?: () => number
}

const DEFAULT_AGENTGATE_URL = 'http://127.0.0.1:7878'

function asRecord(v: unknown): Record<string, unknown> | null {
	return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function asArray(v: unknown): unknown[] {
	return Array.isArray(v) ? v : []
}

function num(v: unknown): number | null {
	return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function parseMs(v: unknown): number | null {
	if (typeof v === 'number' && Number.isFinite(v)) return v
	if (typeof v === 'string' && v.trim()) {
		const parsed = Date.parse(v)
		if (Number.isFinite(parsed)) return parsed
	}
	return null
}

function sanitizeText(v: unknown, max = 160): string {
	return String(v ?? '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, max)
}

export function parseAgentgateStatus(raw: unknown, checkedAt: number): AgentgateHealth | null {
	const root = asRecord(raw)
	if (!root) return null

	const daemon = asRecord(root.daemon)
	const version = typeof daemon?.version === 'string' && daemon.version.trim() ? daemon.version.trim().slice(0, 60) : null
	const alerts: AgentgateAlert[] = []
	const providers: AgentgateHealth['providers'] = []

	// 1. Provider quotas & login health (supports both array and keyed object forms).
	const rawProviders: { key: string; rec: Record<string, unknown> }[] = []
	if (Array.isArray(root.providers)) {
		for (const item of root.providers) {
			const rec = asRecord(item)
			if (rec) rawProviders.push({ key: sanitizeText(rec.provider ?? rec.name ?? rec.id ?? 'provider', 40), rec })
		}
	} else {
		const map = asRecord(root.providers)
		if (map) {
			for (const [key, val] of Object.entries(map)) {
				const rec = asRecord(val)
				if (rec) rawProviders.push({ key: sanitizeText(key, 40), rec })
			}
		}
	}

	for (const { key, rec } of rawProviders) {
		const windows = asArray(rec.windows ?? rec.quotas).map(asRecord).filter((x): x is Record<string, unknown> => !!x)
		let lowestRemainingPct: number | null = num(rec.remainingPct)
		if (lowestRemainingPct === null && num(rec.usedPct) !== null) {
			lowestRemainingPct = Math.max(0, Math.min(100, 100 - num(rec.usedPct)!))
		}
		let resetsAt = parseMs(rec.resetsAt)
		let exhaustedResetsAt: number | null = null
		for (const w of windows) {
			const rem = num(w.remainingPct) ?? (num(w.usedPct) !== null ? Math.max(0, Math.min(100, 100 - num(w.usedPct)!)) : null)
			const rAt = parseMs(w.resetsAt)
			if (rem !== null && rem <= 0 && rAt !== null) {
				exhaustedResetsAt = exhaustedResetsAt === null ? rAt : Math.max(exhaustedResetsAt, rAt)
			}
			if (rem !== null && (lowestRemainingPct === null || rem < lowestRemainingPct)) {
				lowestRemainingPct = rem
				if (rAt !== null) resetsAt = rAt
			} else if (lowestRemainingPct === null && rAt !== null && (resetsAt === null || rAt < resetsAt)) {
				resetsAt = rAt
			}
		}
		if (exhaustedResetsAt !== null) resetsAt = exhaustedResetsAt

		const activeExhausted = rec.activeExhausted === true || rec.exhausted === true || (lowestRemainingPct !== null && lowestRemainingPct <= 0)
		providers.push({ provider: key, activeExhausted, lowestRemainingPct, resetsAt })

		if (activeExhausted) {
			alerts.push({
				severity: 'bad',
				kind: 'quota',
				title: `${key} quota exhausted`,
				detail: resetsAt ? `Active account exhausted; resets at ${new Date(resetsAt).toISOString()}.` : 'Active account has 0% remaining quota.',
				command: `agentgate status`
			})
		} else if (lowestRemainingPct !== null && lowestRemainingPct < 15) {
			const usedPct = Math.round(100 - lowestRemainingPct)
			alerts.push({
				severity: 'warn',
				kind: 'quota',
				title: `${key} quota at ${usedPct}%`,
				detail: `Only ${Math.round(lowestRemainingPct)}% remaining in active quota window.`,
				command: `agentgate status`
			})
		}

		const loginFailed = rec.loginFailed === true || rec.loggedIn === false || rec.authStatus === 'failed' || rec.authStatus === 'expired'
		if (loginFailed) {
			alerts.push({
				severity: 'bad',
				kind: 'login',
				title: `${key} login needs refresh`,
				detail: sanitizeText(rec.loginError ?? rec.error ?? 'Provider authentication failed.'),
				command: `agentgate login ${key}`
			})
		}
	}

	// 2. MCP servers needing login.
	const mcpSource = Array.isArray(root.mcp) ? root.mcp : asArray(asRecord(root.mcp)?.servers)
	for (const item of mcpSource) {
		const rec = asRecord(item)
		if (!rec) continue
		if (rec.needsLogin === true || rec.authStatus === 'needs_login' || rec.status === 'needs_login') {
			const name = sanitizeText(rec.name ?? rec.id ?? 'server', 50)
			alerts.push({
				severity: 'warn',
				kind: 'mcp',
				title: `MCP ${name} needs login`,
				detail: `Re-authenticate MCP server ${name} so agent tools stay connected.`,
				command: `agentgate mcp login ${name}`
			})
		}
	}

	// 3. T3 / shellVars restart needed.
	const shellVars = asRecord(root.shellVars)
	const t3 = asRecord(root.t3)
	if (shellVars?.restartNeeded === true || shellVars?.needsRestart === true || t3?.restartNeeded === true) {
		alerts.push({
			severity: 'warn',
			kind: 'restart',
			title: 'T3 Code restart needed',
			detail: 'Updated shell variables are pending a T3 Code restart.',
			command: 'agentgate t3 restart'
		})
	}

	// 4. Offline always-on nodes.
	const nodes = Array.isArray(root.nodes) ? root.nodes : asArray(asRecord(root.mesh)?.nodes)
	for (const item of nodes) {
		const rec = asRecord(item)
		if (!rec) continue
		const alwaysOn = rec.alwaysOn === true || rec.always_on === true
		const offline = rec.online === false || rec.reachable === false || rec.status === 'offline'
		if (alwaysOn && offline) {
			const label = sanitizeText(rec.label ?? rec.name ?? rec.id ?? 'node', 50)
			alerts.push({
				severity: 'bad',
				kind: 'node',
				title: `Always-on node offline: ${label}`,
				detail: sanitizeText(rec.lastError ?? 'Node is unreachable from Agentgate.'),
				command: 'agentgate nodes'
			})
		}
	}

	// 5. Managed file / sync errors.
	const files = asRecord(root.files)
	const fileErrors = asArray(files?.errors)
	const filesErrorText = typeof files?.error === 'string' && files.error.trim().length > 0 ? files.error.trim() : null
	if (fileErrors.length > 0 || filesErrorText) {
		const firstErr = fileErrors[0]
		const firstErrObj = asRecord(firstErr)
		const detailRaw =
			filesErrorText ??
			(firstErrObj ? (firstErrObj.message ?? firstErrObj.error ?? firstErrObj.path ?? 'Managed files out of sync.') : firstErr) ??
			'Managed files out of sync.'
		alerts.push({
			severity: 'warn',
			kind: 'files',
			title: 'Agentgate file sync issue',
			detail: sanitizeText(detailRaw),
			command: 'agentgate status'
		})
	}

	return {
		reachable: true,
		checkedAt,
		version,
		alerts,
		providers
	}
}

export async function readAgentgateHealth(options: ReadAgentgateOptions = {}): Promise<AgentgateHealth | null> {
	const base = (options.url ?? process.env.FACTORY_AGENTGATE_URL ?? DEFAULT_AGENTGATE_URL).trim().replace(/\/+$/, '')
	if (!base) return null
	const fetcher = options.fetcher ?? fetch
	const timeoutMs = options.timeoutMs ?? 2_000
	const now = options.now ?? Date.now
	try {
		const res = await fetcher(`${base}/api/status`, {
			method: 'GET',
			headers: { accept: 'application/json' },
			signal: AbortSignal.timeout(timeoutMs)
		})
		if (!res.ok) return null
		const json = await res.json().catch(() => null)
		return parseAgentgateStatus(json, now())
	} catch {
		// Agentgate is optional; network errors or timeouts silently omit the pill.
		return null
	}
}

// Reads the local agentgate daemon's health for the Cockpit pill: its version, and always-on nodes that are offline.
// Unreachable means no pill. The address comes from the environment only, and nothing else in the reply is kept, so no
// token or secret it carries reaches the page.
import type { AgentgateAlert, AgentgateHealth } from './cockpit.ts'

export type AgentgateFetch = (input: string | URL, init?: RequestInit) => Promise<Response>

const clip = (v: unknown, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

function parseStatus(raw: unknown, checkedAt: number): AgentgateHealth | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
	const root = raw as { daemon?: { version?: unknown } | null; nodes?: unknown }
	const version = typeof root.daemon?.version === 'string' && root.daemon.version.trim() ? clip(root.daemon.version, 60) : null
	const alerts: AgentgateAlert[] = []
	for (const node of Array.isArray(root.nodes) ? (root.nodes as Record<string, unknown>[]) : []) {
		if (node?.alwaysOn !== true || node.online !== false) continue
		alerts.push({
			severity: 'bad',
			kind: 'node',
			title: `Always-on node offline: ${clip(node.label ?? node.name ?? node.id ?? 'node', 50)}`,
			detail: 'Node is unreachable from Agentgate.',
			command: 'agentgate nodes'
		})
	}
	return { reachable: true, checkedAt, version, alerts, providers: [] }
}

export async function readAgentgateHealth(fetcher: AgentgateFetch = fetch): Promise<AgentgateHealth | null> {
	const base = (process.env.FACTORY_AGENTGATE_URL ?? 'http://127.0.0.1:7878').trim().replace(/\/+$/, '')
	if (!base) return null
	try {
		const res = await fetcher(`${base}/api/status`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(2_000) })
		if (!res.ok) return null
		return parseStatus(await res.json().catch(() => null), Date.now())
	} catch {
		return null
	}
}

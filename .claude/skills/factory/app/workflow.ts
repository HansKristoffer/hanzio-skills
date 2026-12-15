// T3 Workflows config and automatic file sync from `.claude/skills/factory/workflows/` into `~/.t3/workflows/`.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SKILL_DIR } from './env.ts'
import { t3WorkflowsDir } from './t3.ts'

export type WorkflowConfig = {
	enabled: boolean
	project?: string
	schedules: {
		intake: boolean
		ninja: boolean
	}
	intake: {
		project?: string
		repos?: string[]
		maxActive?: number
		maxPerTick?: number
		prompt?: string
	}
	ninja: {
		project?: string
	}
}

export type WorkflowSyncResult = {
	targetDir: string
	updated: string[]
	unchanged: string[]
	skipped?: string
}

const DEFAULT_CONFIG: WorkflowConfig = { enabled: false, schedules: { intake: false, ninja: false }, intake: {}, ninja: {} }
const EFFECT_IMPORT_RE = /\bfrom\s+['"]effect(?:\/[^'"]*)?['"]|\bimport\s+['"]effect(?:\/[^'"]*)?['"]/

export const WORKFLOWS_SOURCE_DIR = join(SKILL_DIR, 'workflows')

const optString = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const optPosInt = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined)

/** Reads optional `<factoryHome>/workflows.json`. Absent or invalid config fails closed (disabled). */
export function loadWorkflowConfig(home: string): WorkflowConfig {
	const file = join(home, 'workflows.json')
	if (!existsSync(file)) return structuredClone(DEFAULT_CONFIG)
	try {
		const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return structuredClone(DEFAULT_CONFIG)
		const sched = (raw.schedules && typeof raw.schedules === 'object' ? raw.schedules : {}) as Record<string, unknown>
		const intakeRaw = (raw.intake && typeof raw.intake === 'object' ? raw.intake : {}) as Record<string, unknown>
		const ninjaRaw = (raw.ninja && typeof raw.ninja === 'object' ? raw.ninja : {}) as Record<string, unknown>
		const repos = Array.isArray(intakeRaw.repos)
			? intakeRaw.repos.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim())
			: undefined
		const project = optString(raw.project)
		const intakeProject = optString(intakeRaw.project)
		const ninjaProject = optString(ninjaRaw.project)
		const maxActive = optPosInt(intakeRaw.maxActive)
		const maxPerTick = optPosInt(intakeRaw.maxPerTick)
		const prompt = optString(intakeRaw.prompt)
		return {
			enabled: raw.enabled === true,
			...(project && { project }),
			schedules: { intake: sched.intake === true, ninja: sched.ninja === true },
			intake: {
				...(intakeProject && { project: intakeProject }),
				...(repos?.length && { repos }),
				...(maxActive && { maxActive }),
				...(maxPerTick && { maxPerTick }),
				...(prompt && { prompt })
			},
			ninja: {
				...(ninjaProject && { project: ninjaProject })
			}
		}
	} catch {
		return structuredClone(DEFAULT_CONFIG)
	}
}

/**
 * Bundles each top-level `factory-*.ts` into a self-contained `.ts` file (inlining `_lib/factory.ts`, keeping `node:*`
 * built-ins external) and writes it atomically to `~/.t3/workflows/` only when bytes changed so T3 hot-reloads cleanly.
 */
export async function syncWorkflowFiles(options: { sourceDir?: string; targetDir?: string } = {}): Promise<WorkflowSyncResult> {
	const sourceDir = options.sourceDir ?? WORKFLOWS_SOURCE_DIR
	const targetDir = options.targetDir ?? t3WorkflowsDir()
	if (!existsSync(sourceDir)) return { targetDir, updated: [], unchanged: [], skipped: `source ${sourceDir} does not exist` }
	const entries = readdirSync(sourceDir, { withFileTypes: true })
		.filter((e) => e.isFile() && /^factory-[a-z0-9-]+\.ts$/.test(e.name))
		.map((e) => e.name)
		.sort()
	if (!entries.length) return { targetDir, updated: [], unchanged: [], skipped: 'no factory-*.ts files found' }
	mkdirSync(targetDir, { recursive: true })
	const updated: string[] = []
	const unchanged: string[] = []
	for (const name of entries) {
		const built = await Bun.build({ entrypoints: [join(sourceDir, name)], format: 'esm', target: 'node', external: ['node:*'] })
		if (!built.success) throw new Error(`Could not bundle workflow ${name}: ${built.logs.map((l) => l.message).join('; ') || 'build failed'}`)
		const output = await built.outputs[0]!.text()
		if (EFFECT_IMPORT_RE.test(output)) throw new Error(`Workflow ${name} imports from "effect", which conflicts with T3 Code's injected runtime`)
		const content = `// Synced by Factory from ${name}. Edit the source in hanzio-skills instead.\n${output}`
		const dest = join(targetDir, name)
		if (existsSync(dest) && readFileSync(dest, 'utf8') === content) unchanged.push(name)
		else {
			const tmp = join(targetDir, `.${name}.tmp.${process.pid}.${Date.now()}`)
			writeFileSync(tmp, content, 'utf8')
			renameSync(tmp, dest)
			updated.push(name)
		}
	}
	return { targetDir, updated, unchanged }
}

// Settings come in layers: built-in defaults, `global`, the project's factory.config.yaml, then the
// page's settings for that repository. A later layer wins. An issue resolves them once, at start.

export type Target = {
	provider?: string
	model?: string
	options?: Record<string, string | boolean>
}

/** `fallback` is a target, or an ordered list of targets, a stage runs on when its own provider refuses the run (a usage limit, a sign-in). */
export type StageSettings = Target & { note?: string; fallback?: Target | Target[] }

export const STAGES = ['research', 'plan', 'implement', 'review', 'land'] as const
export type Stage = (typeof STAGES)[number]
export const DELEGATED = ['research', 'plan', 'implement', 'review'] as const
export type DelegatedStage = (typeof DELEGATED)[number]
/** The stages a thread the user explored in can be handed to the factory at (the Cockpit's Start factory). */
export const ENTRY_STAGES = DELEGATED
export type EntryStage = DelegatedStage

/** Which review requests start a review issue by themselves. `all` adds requests to one of `teams` to the
 * user's direct requests. */
export type ReviewIntake = {
	auto: 'off' | 'direct' | 'all'
	/** Team slugs, the part after `org/`. */
	teams: string[]
	/** The most review issues auto-start keeps open at once. */
	cap: number
}

const INTAKE_DEFAULTS: ReviewIntake = { auto: 'off', teams: [], cap: 3 }

export type Settings = {
	orchestrator: Target
	/** The pipeline that reviews other people's PRs. `intake` describes the user's own review requests, so only
	 * the page's settings for one repository hold it. */
	reviewPipeline: { orchestrator: Target; note?: string; intake?: ReviewIntake }
	resolvePipeline: { orchestrator: Target; note?: string }
	stages: Record<DelegatedStage, StageSettings> & { land: { note?: string } }
	planApproval: 'auto' | 'always' | 'never'
	reviewRounds: number
	rulings: string
	/** Logins or org/team to request once the PR is ready, green and bot-clean. */
	reviewers: string[]
	/** Bot logins whose review of the current head is waited for. */
	bots: string[]
	approval: 'auto' | 'required' | 'off'
	merge: 'auto' | 'ask' | 'never'
	/** Extra logins whose comments count. */
	trust: string[]
	/** Logins never acted on. */
	ignore: string[]
	reviewOverdueHours: number
	/** Commands that set up a new checkout (install, local setup), run in order before its first command. */
	setup: string[]
	/** The buncargo profile `preview up` starts when it names neither apps nor a profile. Empty: buncargo's default. */
	previewProfile: string
	/** Path globs (e.g. `packages/billing/**`, `src/orders/`) whose diffs always trigger a leave-open risk rule. */
	riskPaths: string[]
}

const LISTS = ['reviewers', 'bots', 'trust', 'ignore'] as const
const SCALARS = ['planApproval', 'reviewRounds', 'rulings', 'approval', 'merge', 'reviewOverdueHours'] as const
/** How the factory sets up and starts a checkout. */
const CHECKOUT = ['setup', 'previewProfile', 'riskPaths'] as const

export type PartialSettings = {
	orchestrator?: Target
	stages?: { [S in Stage]?: Settings['stages'][S] }
	reviewPipeline?: { orchestrator?: Target; note?: string; intake?: Partial<ReviewIntake> }
	resolvePipeline?: { orchestrator?: Target; note?: string }
} & Partial<Pick<Settings, (typeof LISTS)[number] | (typeof SCALARS)[number] | (typeof CHECKOUT)[number]>>

export type Source = 'default' | 'global' | 'file' | 'repo'
export type Resolved = { settings: Settings; sources: Record<string, Source> }
export type Layer = 'global' | 'file' | 'repo'
export type Layers = { global?: PartialSettings; file?: PartialSettings | null; repo?: PartialSettings }

export const defaults: Settings = {
	orchestrator: { provider: 'claudeAgent', model: 'claude-fable-5-2', options: { effort: 'medium' } },
	stages: {
		research: { provider: 'claudeAgent', model: 'claude-sonnet-5-5', options: { effort: 'high' } },
		plan: { provider: 'claudeAgent', model: 'claude-opus-5-5', options: { effort: 'high' } },
		implement: {},
		review: { provider: 'codex', model: 'gpt-6-astra', options: { reasoningEffort: 'high' } },
		land: {}
	},
	reviewPipeline: { orchestrator: { provider: 'claudeAgent', model: 'claude-opus-5-5', options: { effort: 'high' } } },
	resolvePipeline: { orchestrator: {} },
	planApproval: 'auto',
	reviewRounds: 2,
	rulings: '',
	reviewers: [],
	bots: [],
	approval: 'auto',
	merge: 'auto',
	trust: [],
	ignore: [],
	reviewOverdueHours: 24,
	setup: [],
	previewProfile: '',
	riskPaths: []
}

const APPROVALS = ['auto', 'always', 'never']
const ENUMS: Record<string, string[]> = {
	planApproval: APPROVALS,
	approval: ['auto', 'required', 'off'],
	merge: ['auto', 'ask', 'never']
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

function checkKeys(value: Record<string, unknown>, allowed: string[], path: string) {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) throw new Error(`${path}${key}: unknown key`)
	}
}

function checkString(value: unknown, path: string) {
	if (typeof value !== 'string') throw new Error(`${path}: must be text`)
}

function checkTarget(value: Record<string, unknown>, path: string, extra: string[] = []) {
	checkKeys(value, ['provider', 'model', 'options', ...extra], path ? `${path}.` : '')
	const hasProvider = value.provider !== undefined
	const hasModel = value.model !== undefined
	if (hasProvider !== hasModel) throw new Error(`${path}: provider and model must be given together`)
	if (value.options !== undefined && !hasModel) throw new Error(`${path}.options: needs provider and model`)
	if (hasProvider) {
		checkString(value.provider, `${path}.provider`)
		if (!(value.provider as string).trim()) throw new Error(`${path}.provider: cannot be empty`)
	}
	if (hasModel) {
		checkString(value.model, `${path}.model`)
		if (!(value.model as string).trim()) throw new Error(`${path}.model: cannot be empty`)
	}
	if (value.options !== undefined) {
		if (!isObject(value.options)) throw new Error(`${path}.options: must be a mapping`)
		for (const [key, option] of Object.entries(value.options)) {
			if (typeof option !== 'string' && typeof option !== 'boolean') {
				throw new Error(`${path}.options.${key}: must be text or true/false`)
			}
		}
	}
}

function checkPipeline(key: 'reviewPipeline' | 'resolvePipeline', value: unknown, layer: Layer | undefined) {
	if (!isObject(value)) throw new Error(`${key}: must be a mapping`)
	checkKeys(value, key === 'reviewPipeline' ? ['orchestrator', 'note', 'intake'] : ['orchestrator', 'note'], `${key}.`)
	if (value.orchestrator !== undefined) {
		if (!isObject(value.orchestrator)) throw new Error(`${key}.orchestrator: must be a mapping`)
		checkTarget(value.orchestrator, `${key}.orchestrator`)
	}
	if (value.note !== undefined) checkString(value.note, `${key}.note`)

	const intake = value.intake
	if (intake === undefined) return
	// A shared config file or the all-projects layer would turn one person's review requests into everyone's.
	if (layer === 'global' || layer === 'file') {
		throw new Error(`reviewPipeline.intake: kept on this machine only; set it in the page's Settings`)
	}

	if (!isObject(intake)) throw new Error('reviewPipeline.intake: must be a mapping')
	checkKeys(intake, ['auto', 'teams', 'cap'], 'reviewPipeline.intake.')
	const autos = ['off', 'direct', 'all']
	if (intake.auto !== undefined && !autos.includes(intake.auto as string)) {
		throw new Error(`reviewPipeline.intake.auto: must be one of ${autos.join(', ')}`)
	}
	if (intake.teams !== undefined) {
		if (!Array.isArray(intake.teams)) throw new Error('reviewPipeline.intake.teams: must be a list of team slugs')
		intake.teams.forEach((team, i) => {
			if (typeof team !== 'string' || !/^[a-z0-9-]+$/.test(team)) {
				throw new Error(`reviewPipeline.intake.teams[${i}]: ${String(team)} is not a team slug`)
			}
		})
	}
	checkWhole(intake.cap, 'reviewPipeline.intake.cap', 1, 10)
	// With no team listed, `all` would start no more than `direct` does, which reads as a mistake.
	if (intake.auto === 'all' && !(Array.isArray(intake.teams) && intake.teams.length)) {
		throw new Error('reviewPipeline.intake.teams: auto all needs at least one team')
	}
}

/** Checks one layer and returns it typed. The message names the key's path, such as `stages.reviw: unknown key`.
 * `layer` is where the value will be stored, which decides the keys it may hold. */
export function validate(value: unknown, where = 'settings', layer?: Layer): PartialSettings {
	if (value === null || value === undefined) return {}
	if (!isObject(value)) throw new Error(`${where}: must be a mapping`)
	checkKeys(value, ['orchestrator', 'stages', 'reviewPipeline', 'resolvePipeline', ...LISTS, ...SCALARS, ...CHECKOUT], '')
	if (value.reviewPipeline !== undefined) checkPipeline('reviewPipeline', value.reviewPipeline, layer)
	if (value.resolvePipeline !== undefined) checkPipeline('resolvePipeline', value.resolvePipeline, layer)
	if (value.orchestrator !== undefined) {
		if (!isObject(value.orchestrator)) throw new Error('orchestrator: must be a mapping')
		checkTarget(value.orchestrator, 'orchestrator')
	}
	if (value.stages !== undefined) {
		if (!isObject(value.stages)) throw new Error('stages: must be a mapping')
		checkKeys(value.stages, [...STAGES], 'stages.')
		for (const [stage, settings] of Object.entries(value.stages)) {
			const path = `stages.${stage}`
			if (!isObject(settings)) throw new Error(`${path}: must be a mapping`)
			if (stage === 'land') checkKeys(settings, ['note'], `${path}.`)
			else checkTarget(settings, path, ['note', 'fallback'])
			if (settings.fallback !== undefined) {
				if (Array.isArray(settings.fallback)) {
					if (settings.fallback.length === 0) throw new Error(`${path}.fallback: must be a target or a non-empty list of targets`)
					settings.fallback.forEach((entry, i) => {
						const itemPath = `${path}.fallback[${i}]`
						if (!isObject(entry)) throw new Error(`${itemPath}: must be a mapping`)
						checkTarget(entry, itemPath)
						if (entry.model === undefined) throw new Error(`${itemPath}: needs provider and model`)
					})
				} else {
					if (!isObject(settings.fallback)) throw new Error(`${path}.fallback: must be a mapping`)
					checkTarget(settings.fallback, `${path}.fallback`)
					if (settings.fallback.model === undefined) throw new Error(`${path}.fallback: needs provider and model`)
				}
			}
			if (settings.note !== undefined) checkString(settings.note, `${path}.note`)
		}
	}
	for (const [key, allowed] of Object.entries(ENUMS)) {
		if (value[key] !== undefined && !allowed.includes(value[key] as string)) {
			throw new Error(`${key}: must be one of ${allowed.join(', ')}`)
		}
	}
	checkWhole(value.reviewRounds, 'reviewRounds', 0, 5)
	checkWhole(value.reviewOverdueHours, 'reviewOverdueHours', 1, 720)
	if (value.rulings !== undefined) checkString(value.rulings, 'rulings')
	for (const key of LISTS) {
		const list = value[key]
		if (list === undefined) continue
		if (!Array.isArray(list)) throw new Error(`${key}: must be a list of logins`)
		list.forEach((login, i) => {
			if (typeof login !== 'string' || !/^[A-Za-z0-9][\w.\-[\]]*(\/[\w.-]+)?$/.test(login)) {
				throw new Error(`${key}[${i}]: ${String(login)} is not a GitHub login or org/team`)
			}
		})
	}
	if (value.setup !== undefined) {
		if (!Array.isArray(value.setup)) throw new Error('setup: must be a list of commands')
		value.setup.forEach((command, i) => {
			if (typeof command !== 'string' || !command.trim()) throw new Error(`setup[${i}]: must be a command`)
		})
	}
	if (value.previewProfile !== undefined) {
		checkString(value.previewProfile, 'previewProfile')
		if (!/^[\w.-]*$/.test(value.previewProfile as string)) throw new Error(`previewProfile: ${value.previewProfile} is not a profile name`)
	}
	if (value.riskPaths !== undefined) {
		if (!Array.isArray(value.riskPaths)) throw new Error('riskPaths: must be a list of path patterns')
		value.riskPaths.forEach((pattern, i) => {
			if (typeof pattern !== 'string' || !pattern.trim() || /[\r\n]/.test(pattern) || pattern.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(pattern)) {
				throw new Error(`riskPaths[${i}]: ${String(pattern)} is not a relative path pattern`)
			}
		})
	}
	return value as PartialSettings
}

function checkWhole(value: unknown, key: string, min: number, max: number) {
	if (value === undefined) return
	if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${key}: must be a whole number from ${min} to ${max}`)
	}
}

/** Compares logins as GitHub does: case-insensitively, with a bot's `[bot]` suffix optional. */
export const sameLogin = (a: string | null | undefined, b: string | null | undefined) =>
	!!a && !!b && a.toLowerCase().replace(/\[bot\]$/, '') === b.toLowerCase().replace(/\[bot\]$/, '')

const targetOf = (value: Target): Target => {
	const target: Target = { provider: value.provider, model: value.model }
	if (value.options) target.options = value.options
	return target
}

/** Resolves the layers in order. A target (provider, model, options) is one unit: a layer that sets one replaces it whole. */
export function resolve(layers: Layers): Resolved {
	const settings: Settings = structuredClone(defaults)
	const sources: Record<string, Source> = {}
	const mark = (key: string, source: Source) => {
		sources[key] = source
	}
	mark('orchestrator', 'default')
	for (const stage of STAGES) {
		if (stage !== 'land') mark(`stages.${stage}`, 'default')
		if (stage !== 'land') mark(`stages.${stage}.fallback`, 'default')
		mark(`stages.${stage}.note`, 'default')
	}
	for (const key of ['orchestrator', 'note', 'intake']) mark(`reviewPipeline.${key}`, 'default')
	mark('resolvePipeline.note', 'default')
	for (const key of [...SCALARS, ...LISTS, ...CHECKOUT]) mark(key, 'default')

	const ordered: [Source, PartialSettings | null | undefined][] = [
		['global', layers.global],
		['file', layers.file],
		['repo', layers.repo]
	]
	for (const [source, layer] of ordered) {
		if (!layer) continue
		if (layer.orchestrator?.model) {
			settings.orchestrator = targetOf(layer.orchestrator)
			mark('orchestrator', source)
		}
		for (const stage of STAGES) {
			const given = layer.stages?.[stage]
			if (!given) continue
			if (stage !== 'land' && 'model' in given && given.model) {
				const { note, fallback } = settings.stages[stage]
				settings.stages[stage] = { ...targetOf(given), ...(fallback && { fallback }), ...(note !== undefined && { note }) }
				mark(`stages.${stage}`, source)
			}
			if (stage !== 'land' && 'fallback' in given && given.fallback) {
				if (Array.isArray(given.fallback)) {
					const chain = given.fallback.filter((t) => t?.model).map(targetOf)
					if (chain.length) {
						settings.stages[stage].fallback = chain
						mark(`stages.${stage}.fallback`, source)
					}
				} else if (given.fallback.model) {
					settings.stages[stage].fallback = targetOf(given.fallback)
					mark(`stages.${stage}.fallback`, source)
				}
			}
			if (given.note !== undefined) {
				settings.stages[stage].note = given.note
				mark(`stages.${stage}.note`, source)
			}
		}
		for (const key of ['reviewPipeline', 'resolvePipeline'] as const) {
			const pipeline = layer[key]
			if (pipeline?.orchestrator?.model) {
				settings[key].orchestrator = targetOf(pipeline.orchestrator)
				mark(`${key}.orchestrator`, source)
			}
			if (pipeline?.note !== undefined) {
				settings[key].note = pipeline.note
				mark(`${key}.note`, source)
			}
		}
		const review = layer.reviewPipeline
		if (review?.intake) {
			settings.reviewPipeline.intake = { ...structuredClone(INTAKE_DEFAULTS), ...review.intake }
			mark('reviewPipeline.intake', source)
		}
		// A list replaces the list below it, like any other value.
		for (const key of [...SCALARS, ...LISTS, ...CHECKOUT]) {
			if (layer[key] === undefined) continue
			;(settings as Record<string, unknown>)[key] = layer[key]
			mark(key, source)
		}
	}

	// A stage with no target of its own runs on the orchestrator's model.
	if (!settings.resolvePipeline.orchestrator.model) {
		settings.resolvePipeline.orchestrator = targetOf(settings.orchestrator)
		mark('resolvePipeline.orchestrator', sources.orchestrator!)
	}
	for (const stage of DELEGATED) {
		if (!settings.stages[stage].model) {
			const { note, fallback } = settings.stages[stage]
			settings.stages[stage] = { ...targetOf(settings.orchestrator), ...(fallback && { fallback }), ...(note !== undefined && { note }) }
			sources[`stages.${stage}`] = sources.orchestrator as Source
		}
	}
	return { settings, sources }
}

/** The ordered fallback targets configured for a delegated stage (empty when none is set). */
export function stageFallbacks(settings: Settings, stage: DelegatedStage): Target[] {
	const raw = settings.stages[stage].fallback
	if (!raw) return []
	return Array.isArray(raw) ? raw.map(targetOf) : [targetOf(raw)]
}

/** The target a delegated stage runs on, without its note or fallbacks. */
export const stageTarget = (settings: Settings, stage: DelegatedStage): Target => targetOf(settings.stages[stage])

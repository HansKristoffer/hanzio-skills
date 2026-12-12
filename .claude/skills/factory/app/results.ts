// The result each stage's child reports with `factory report --done --result-file`. One definition per
// stage gives both the text the brief shows and the check the service runs, so they cannot drift.

export type Shape =
	| { t: 'string' }
	| { t: 'number' }
	| { t: 'boolean' }
	| { t: 'enum'; values: readonly (string | boolean)[] }
	| { t: 'list'; of: Shape; max?: number }
	| { t: 'object'; fields: Record<string, Shape>; optional: readonly string[] }
	| { t: 'either'; of: readonly Shape[] }

const str: Shape = { t: 'string' }
const num: Shape = { t: 'number' }
const bool: Shape = { t: 'boolean' }
const oneOf = (...values: (string | boolean)[]): Shape => ({ t: 'enum', values })
const list = (of: Shape, max?: number): Shape => ({ t: 'list', of, ...(max !== undefined && { max }) })
const obj = (fields: Record<string, Shape>, optional: string[] = []): Shape => ({ t: 'object', fields, optional })
const either = (...of: Shape[]): Shape => ({ t: 'either', of })

/** A question only the user can settle, with what the stage went on with. */
const undecided = list(obj({ question: str, recommendation: str, options: list(str), oneWay: bool }, ['options']))

const reviewFinding = (withFile: boolean) =>
	obj(
		{
			...(withFile && { file: str, line: num }),
			severity: withFile ? oneOf('important', 'nit', 'pre-existing') : oneOf('important', 'nit'),
			title: str,
			text: str
		},
		withFile ? ['line', 'title'] : ['title']
	)

export const RESULT_SHAPES = {
	research: obj(
		{
			/** What is asked, or what fails for whom, in plain words. The issue's page opens with it. */
			asked: str,
			kind: oneOf('bug', 'feature'),
			size: oneOf('S', 'M', 'L'),
			/** `review` only for an issue that took in a PR and asks nothing built on it. */
			route: oneOf('implement', 'plan', 'review'),
			/** The command that shows the problem, the commit it ran on, and what it printed there. Omitted for a feature. */
			reproduction: either(obj({ command: str, base: str, observed: str }), obj({ notPossible: str })),
			checks: list(obj({ command: str, baseline: str })),
			/** What the item adds to its text: comments, linked items, and each image or attachment saved with what it shows. */
			item: obj(
				{
					read: str,
					/** `path` is left out for an image a tool showed but could not save, such as a Linear MCP's image tool. */
					files: list(obj({ path: str, from: str, shows: str }, ['path'])),
					/** What could not be read, and why: no tool for the tracker, a link that needs a sign-in. */
					missing: str
				},
				['files', 'missing']
			),
			undecided,
			notes: str
		},
		['reproduction', 'item', 'undecided', 'notes']
	),
	plan: obj({
		/** What the person who approves the plan will get, and what waits for later, in plain words. */
		planned: str,
		/** The plan as at most seven one-line bullets in plain words. The page shows them on the approval, with the whole plan one click away. */
		outline: list(str, 7),
		plan: str,
		criteria: list(str, 5),
		proof: str,
		undecided,
		/** The slices left for later. `after` names the titles of the other later slices that must ship before this one. */
		later: list(obj({ title: str, body: str, after: list(str) }, ['after']))
	}),
	'review-plan': obj({ findings: list(reviewFinding(false)), upheld: list(str) }, ['upheld']),
	implement: obj(
		{
			/** What the PR does for the person who asked, in plain words. The page shows it above the merge decision. */
			built: str,
			prUrl: str,
			commit: str,
			claims: list(obj({ claim: str, evidence: str })),
			notChecked: list(str),
			/** What you saw beside the change and left alone, each with why. */
			leftOut: list(str),
			decisions: list(obj({ decision: str, confidence: oneOf('low', 'medium', 'high') })),
			findings: list(obj({ id: str, outcome: oneOf('fixed', 'declined'), commit: str, reason: str }, ['commit', 'reason'])),
			/** What was captured for the reviewer and why, or why nothing was. */
			media: str,
			/** How a person tries the change in the running app. */
			tryIt: str,
			/** The numbers of a change made to move one: the same run on the base commit and on the head. */
			measured: obj(
				{ how: str, base: str, head: str, rows: list(obj({ what: str, before: str, after: str })), same: str },
				['same']
			)
		},
		['findings', 'media', 'tryIt', 'measured']
	),
	review: obj(
		{
			commit: str,
			findings: list(reviewFinding(true)),
			/** Research's reproduction run again on the reviewed head; `none` when research had no command. */
			reproductionOnHead: oneOf('passes', 'fails', 'none'),
			testsFailWithoutFix: oneOf(true, false, 'no-new-tests'),
			risk: obj({
				door: oneOf('one-way', 'two-way'),
				reach: oneOf('local', 'module', 'app', 'data'),
				unrelated: list(str),
				focus: list(str)
			}),
			upheld: list(str),
			/** The models that read the diff. `stoodInFor` names the brief's reviewer a spare replaced. */
			reviewers: list(obj({ provider: str, model: str, stoodInFor: str }, ['stoodInFor'])),
			/** Each requirement of the ask, quoted, with how the head meets it. A `missing` one is also an `important` finding. */
			ask: list(obj({ requirement: str, status: oneOf('met', 'partial', 'missing'), where: str }, ['where'])),
			/** Questions only the user can settle; the orchestrator asks them. */
			undecided,
			notChecked: list(str)
		},
		['upheld', 'ask', 'undecided', 'notChecked']
	)
} as const satisfies Record<string, Shape>

export type ResultKind = keyof typeof RESULT_SHAPES

export function failedReviewProof(result: { reproductionOnHead?: string; testsFailWithoutFix?: boolean | string; ask?: { status: string }[] }) {
	return result.reproductionOnHead === 'fails' || result.testsFailWithoutFix === false || result.ask?.some((a) => a.status === 'missing')
}

/** Once this slice ships the orchestrator files each follow-up with its prerequisites' issue numbers. */
export function checkPlan(plan: { criteria: string[]; proof: string; later: { title: string; body: string; after?: string[] }[] }) {
	const criteria = new Set(plan.criteria.map((c) => c.trim()))
	if (!criteria.size || criteria.has('') || criteria.size !== plan.criteria.length) return 'result.criteria: give one to five distinct, checkable criteria'
	if (!plan.proof.trim()) return 'result.proof: say how to verify this slice'
	if (plan.later.some((s) => !s.body.trim())) return 'result.later: describe the work in each follow-up'
	const remaining = new Map(plan.later.map((slice) => [slice.title, slice.after ?? []]))
	if (remaining.size !== plan.later.length || plan.later.some((s) => !s.title.trim())) return 'result.later: give each follow-up a distinct, nonempty title'
	for (const [title, after] of remaining) {
		for (const dependency of after) {
			if (!remaining.has(dependency)) return `result.later: "${title}" depends on unknown title "${dependency}"`
		}
	}
	while (remaining.size) {
		const before = remaining.size
		for (const [title, after] of remaining) {
			if (after.every((dependency) => !remaining.has(dependency))) remaining.delete(title)
		}
		if (remaining.size === before) return `result.later: circular dependencies prevent filing ${[...remaining.keys()].join(', ')}`
	}
	return null
}

/** Every outcome a child can end with: done with its stage's result, or the stops that apply to that stage. */
export function outcomeShape(kind: ResultKind): Shape {
	const stops: Shape[] = [
		obj({ outcome: oneOf('done'), result: RESULT_SHAPES[kind] }),
		...(kind === 'research'
			? [obj({ outcome: oneOf('not-a-bug', 'already-fixed'), reason: str }), obj({ outcome: oneOf('duplicate'), duplicateOf: str })]
			: kind === 'plan' || kind === 'implement'
				? [obj({ outcome: oneOf('already-fixed'), reason: str })]
				: []),
		obj({ outcome: oneOf('blocked'), missing: str, tried: list(str) }),
		obj({ outcome: oneOf('needs-decision'), question: str, recommendation: str, options: list(str), oneWay: bool }, ['options'])
	]
	return either(...stops)
}

/** The shape as the brief shows it, such as `{ kind: 'bug' | 'feature', line?: number }`. */
export function describe(shape: Shape): string {
	switch (shape.t) {
		case 'string':
		case 'number':
			return shape.t
		case 'boolean':
			return 'true | false'
		case 'enum':
			return shape.values.map((v) => (typeof v === 'string' ? `'${v}'` : String(v))).join(' | ')
		case 'list': {
			const inner = describe(shape.of)
			const item = shape.of.t === 'object' ? `[${inner}]` : `${shape.of.t === 'enum' || shape.of.t === 'either' ? `(${inner})` : inner}[]`
			return shape.max === undefined ? item : `${item} (at most ${shape.max})`
		}
		case 'object': {
			const fields = Object.entries(shape.fields).map(
				([key, value]) => `${key}${shape.optional.includes(key) ? '?' : ''}: ${describe(value)}`
			)
			return `{ ${fields.join(', ')} }`
		}
		case 'either':
			return shape.of.map(describe).join(' | ')
	}
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

/** Checks a value against a shape. Returns the first problem with the key's path, or null. */
export function check(value: unknown, shape: Shape, path = 'result'): string | null {
	switch (shape.t) {
		case 'string':
			return typeof value === 'string' ? null : `${path}: must be text`
		case 'number':
			return typeof value === 'number' && Number.isFinite(value) ? null : `${path}: must be a number`
		case 'boolean':
			return typeof value === 'boolean' ? null : `${path}: must be true or false`
		case 'enum':
			return shape.values.includes(value as string) ? null : `${path}: ${JSON.stringify(value)} is not one of ${describe(shape)}`
		case 'list': {
			if (!Array.isArray(value)) return `${path}: must be a list`
			if (shape.max !== undefined && value.length > shape.max) return `${path}: has ${value.length} items, at most ${shape.max}`
			for (const [i, item] of value.entries()) {
				const problem = check(item, shape.of, `${path}[${i}]`)
				if (problem) return problem
			}
			return null
		}
		case 'object': {
			if (!isObject(value)) return `${path}: must be an object`
			for (const key of Object.keys(value)) {
				if (!Object.hasOwn(shape.fields, key)) return `${path}.${key}: unknown key; the keys are ${Object.keys(shape.fields).join(', ')}`
			}
			for (const [key, field] of Object.entries(shape.fields)) {
				if (value[key] === undefined) {
					if (shape.optional.includes(key)) continue
					return `${path}.${key}: is missing`
				}
				const problem = check(value[key], field, `${path}.${key}`)
				if (problem) return problem
			}
			return null
		}
		case 'either': {
			const problems = shape.of.map((option) => check(value, option, path))
			if (problems.some((p) => p === null)) return null
			// For outcomes, explain against the branch the value names, not the first branch.
			const hasOutcomeBranch = shape.of.some((o) => o.t === 'object' && Object.hasOwn(o.fields, 'outcome'))
			if (hasOutcomeBranch && isObject(value) && Object.hasOwn(value, 'outcome')) {
				const named = shape.of.findIndex(
					(option) => option.t === 'object' && option.fields.outcome !== undefined && check(value.outcome, option.fields.outcome, '') === null
				)
				if (named >= 0) return problems[named]!
				const outcomes = shape.of.flatMap((o) => (o.t === 'object' && o.fields.outcome?.t === 'enum' ? o.fields.outcome.values : []))
				return `${path}.outcome: ${JSON.stringify(value.outcome)} is not one of ${outcomes.map((o) => `'${o}'`).join(', ')}`
			}
			return problems.find((p) => !p?.endsWith('must be an object')) ?? problems[0]!
		}
	}
}

const CIRCULAR_RECOMMENDATION =
	/\b(?:authorize|approve) the (?:mitigations|items|changes|options) you approve\b|\bdecide (?:what|which) (?:you approve|to approve)\b|\bspecify the approved scope\b|\breview and decide\b/i
const OPAQUE_REFERENCE =
	/\b(?:described in|see|refer to|per) the (?:private )?(?:review )?material\b|\blinked from the issue\b|\bdescribed in the issue\b/i
const INLINE_URL = /https?:\/\/[^\s<>)\]]+/
const MAX_LABEL_CHARS = 240

/** Checks a `factory ask` payload before it reaches Needs you. Returns every problem to fix, or an empty list. */
export function lintAsk(input: {
	kind: string
	question: string
	recommendation: string
	options: string[]
	body?: string | null
}): string[] {
	const missing: string[] = []
	if ((input.kind === 'question' || input.kind === 'plan' || input.kind === 'merge') && !input.question.includes('?')) {
		missing.push("question: start with a clear question ending in '?' so it is answerable as the page headline")
	}
	if (CIRCULAR_RECOMMENDATION.test(input.recommendation)) {
		missing.push('recommend: give a concrete recommendation the reviewer can accept in one tap, not a circular prompt')
	}
	if (/[\r\n]/.test(input.recommendation) || input.recommendation.length > MAX_LABEL_CHARS) {
		missing.push(`recommend: keep the choice label to one short line (at most ${MAX_LABEL_CHARS} characters); put tradeoffs in --question`)
	}
	for (const [i, opt] of input.options.entries()) {
		if (/[\r\n]/.test(opt) || opt.length > MAX_LABEL_CHARS) {
			missing.push(`options[${i}]: keep each choice label to one short line (at most ${MAX_LABEL_CHARS} characters)`)
		}
	}
	const fullText = `${input.question}\n${input.body ?? ''}`
	if (OPAQUE_REFERENCE.test(input.question) && !INLINE_URL.test(fullText)) {
		missing.push('question: inline concrete facts or a direct https:// link instead of pointing vaguely at linked material')
	}
	return missing
}

// Shared helpers for Factory's T3 Workflows. Bundled inline into each `~/.t3/workflows/factory-*.ts` by
// `factory workflows sync` so T3 Code hot-reloads edits without a server restart. Never import from `effect`.

export type JsonShape =
	| { t: 'string' }
	| { t: 'number' }
	| { t: 'boolean' }
	| { t: 'enum'; values: readonly (string | boolean)[] }
	| { t: 'list'; of: JsonShape; max?: number }
	| { t: 'object'; fields: Record<string, JsonShape>; optional: readonly string[] }
	| { t: 'either'; of: readonly JsonShape[] }

/** Converts Factory's plain JSON `Shape` (app/results.ts) into an Effect v4 `Schema` using the injected global. */
export function shapeToSchema(S: any, shape: JsonShape): any {
	switch (shape.t) {
		case 'string':
			return S.String
		case 'number':
			return S.Number
		case 'boolean':
			return S.Boolean
		case 'enum':
			return shape.values.length === 1 ? S.Literal(shape.values[0]) : S.Union(shape.values.map((v) => S.Literal(v)))
		case 'list': {
			const arr = S.Array(shapeToSchema(S, shape.of))
			return shape.max !== undefined && typeof S.isMaxLength === 'function' ? arr.check(S.isMaxLength(shape.max)) : arr
		}
		case 'object': {
			const fields: Record<string, any> = {}
			const optional = new Set(shape.optional)
			for (const [key, field] of Object.entries(shape.fields)) {
				const inner = shapeToSchema(S, field)
				fields[key] = optional.has(key) ? S.optional(inner) : inner
			}
			return S.Struct(fields)
		}
		case 'either':
			return shape.of.length === 1 ? shapeToSchema(S, shape.of[0]!) : S.Union(shape.of.map((o) => shapeToSchema(S, o)))
	}
}

async function rawFetch(method: 'GET' | 'POST', path: string, body?: unknown, issueId?: string) {
	const base = `http://127.0.0.1:${process.env.FACTORY_PORT || 4440}`
	const headers: Record<string, string> = {}
	if (method !== 'GET') headers['content-type'] = 'application/json'
	if (issueId) headers['x-factory-thread'] = issueId
	const res = await fetch(`${base}${path}`, {
		method,
		headers,
		...(body !== undefined && { body: JSON.stringify(body) }),
		signal: AbortSignal.timeout(30_000)
	})
	const text = await res.text()
	let data: any = {}
	if (text) {
		try {
			data = JSON.parse(text)
		} catch {
			data = { raw: text.slice(0, 300) }
		}
	}
	return { ok: res.ok, status: res.status, data, error: res.ok ? null : (typeof data?.error === 'string' ? data.error : text.slice(0, 300)) }
}

/** Calls Factory's existing local HTTP API (`http://127.0.0.1:<FACTORY_PORT>`), throwing on non-2xx. */
export function factoryApi(method: 'GET' | 'POST', path: string, body?: unknown, issueId?: string) {
	return (globalThis as any).Effect.tryPromise(async () => {
		const res = await rawFetch(method, path, body, issueId)
		if (!res.ok) throw new Error(`Factory ${method} ${path} failed (${res.status}): ${res.error ?? ''}`)
		return res.data
	})
}

/** Extracts the string thread id from T3 Workflows' `AgentThread` object (`{ threadId, environment? }`). */
export function threadIdOf(thread: unknown): string | null {
	if (typeof thread === 'string') return thread
	if (thread && typeof thread === 'object' && typeof (thread as { threadId?: unknown }).threadId === 'string') {
		return (thread as { threadId: string }).threadId
	}
	return null
}

/** Runs one Factory stage using `/api/issue/run` and `/api/runs/:id/report`, with up to 2 semantic correction turns. */
export function runStage(
	issueId: string,
	workflowToken: string | undefined,
	stage: 'research' | 'plan' | 'implement' | 'review',
	round = 1,
	opts: { on?: 'plan' | 'pr'; context?: string; head?: string; tag?: string; thread?: unknown } = {}
) {
	const { Effect, Schema, T3 } = globalThis as any
	const { step, agent } = T3
	return Effect.gen(function* () {
		const prefix = opts.tag ?? `${stage}${opts.on ? `-${opts.on}` : ''}/${round}`
		const runPayload: Record<string, unknown> = {
			stage,
			workflow: true,
			...(workflowToken && { workflowToken }),
			...(opts.on && { on: opts.on }),
			...(opts.context && { context: opts.context }),
			...(opts.head && { head: opts.head })
		}
		const job = yield* step(`${prefix}/run`, { returns: Schema.Json }, factoryApi('POST', '/api/issue/run', runPayload, issueId))
		const schema = shapeToSchema(Schema, job.shape)
		const agentOpts: Record<string, unknown> = opts.thread
			? { thread: opts.thread, brief: job.brief, returns: schema, timeout: job.timeout }
			: {
					project: job.project,
					brief: job.brief,
					returns: schema,
					timeout: job.timeout,
					workspace: job.worktree ? { type: 'worktree', baseRef: job.baseSha, startFromOrigin: false } : { type: 'root' },
					...(job.model && { model: job.model })
				}
		let res = yield* agent(`${prefix}/agent`, agentOpts)
		for (let attempt = 0; attempt <= 2; attempt++) {
			const reportStep = attempt === 0 ? `${prefix}/report` : `${prefix}/report-fix-${attempt}`
			const rep = yield* step(
				reportStep,
				{ returns: Schema.Json },
				Effect.tryPromise(async () => {
					const r = await rawFetch(
						'POST',
						`/api/runs/${encodeURIComponent(job.run)}/report`,
						{
							done: true,
							workflow: true,
							...(workflowToken && { workflowToken }),
							workerId: threadIdOf(res.thread),
							text: `${stage} completed via workflow`,
							result: res.value
						},
						issueId
					)
					if (!r.ok && r.status !== 400) throw new Error(`Factory POST /api/runs/${job.run}/report failed (${r.status}): ${r.error ?? ''}`)
					return r
				})
			)
			if (rep.ok) return { value: res.value as { outcome: string; result?: Record<string, any> }, thread: res.thread }
			if (attempt === 2) {
				yield* step(
					`${prefix}/report-fail`,
					{ returns: Schema.Void },
					Effect.tryPromise(() => Promise.reject(new Error(`Stage ${stage} result rejected after retries: ${rep.error ?? 'HTTP 400'}`)))
				)
			}
			res = yield* agent(`${prefix}/fix-${attempt + 1}`, {
				thread: res.thread,
				brief: `Factory rejected your ${stage} result:\n\n${rep.error ?? 'validation failed'}\n\nFix every item above and resubmit the structured result.`,
				returns: schema,
				timeout: '15 minutes'
			})
		}
		return { value: res.value as { outcome: string; result?: Record<string, any> }, thread: res.thread }
	})
}

/** Sleeps until Factory has zero open blocking decisions on this issue (woken by signal, 10m timeout safety net). */
export function waitUntilUnblocked(issueId: string, workflowToken: string | undefined, tag: string, maxChecks = 100) {
	const { Effect, Schema, T3 } = globalThis as any
	const { step, wait, stop } = T3
	return Effect.gen(function* () {
		for (let i = 1; i <= maxChecks; i++) {
			const status = yield* step(
				`${tag}/status/${i}`,
				{ returns: Schema.Json },
				factoryApi(
					'POST',
					'/api/issue/status',
					{ workflow: true, ...(workflowToken && { workflowToken }), workflowWait: `${tag}/wait/${i}` },
					issueId
				)
			)
			if (status.issue?.state !== 'open') return yield* stop('issue closed')
			const blocking = (status.decisions ?? []).filter((d: any) => d.answer === null && d.supersededBy === null && !d.provisional)
			if (!blocking.length) return status
			yield* wait(`${tag}/wait/${i}`, { returns: Schema.Json, timeout: '10 minutes' })
		}
		return yield* stop(`timed out waiting on ${tag}`)
	})
}

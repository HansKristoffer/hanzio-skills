#!/usr/bin/env bun
// A failed start can leave a run and addresses behind, including apps from an earlier start.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const log = process.env.FAKE_BUNCARGO_LOG!
const state = log + '.run'
appendFileSync(log, `${JSON.stringify({ args, cwd: process.cwd() })}\n`)
const run = { pid: 123, sessionId: existsSync(state) ? readFileSync(state, 'utf8') : 'session-one', detached: true, idleLimitMs: 7_200_000, primaryApp: 'shopify admin' }
if (args[0] === 'dev') {
	writeFileSync(state, run.sessionId)
	const fail = !!process.env.FAKE_BUNCARGO_FAIL
	console.log(JSON.stringify({
		pid: run.pid, outcome: fail ? 'failed' : 'up', seed: { status: 'succeeded' },
		failures: fail ? [{ code: 'PORT_BUSY' }] : [],
		apps: [
			{ name: 'web', status: 'ready', url: 'http://localhost:5173' },
			{ name: 'shopify admin', status: 'ready', url: 'https://admin.example.test/store' },
			{ name: 'api', status: 'starting', url: 'http://localhost:3000' }
		],
		services: [{ url: 'postgresql://example.invalid' }]
	}))
	if (fail) process.exit(1)
}
if (args[0] === 'status') console.log(JSON.stringify({ root: process.cwd(), runs: existsSync(state) ? [run] : [] }))
if (args[0] === 'stop' && args[1] === '--run=session-one') rmSync(state)

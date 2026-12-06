// The one place a change is published. Every listener hears every change and picks what it wants: the page's
// long-poll on /api/changes, MCP's wait_for_update and the MCP event streams.

/** What the page's long-poll returns for one factory change: it refetches what the issue (or, for null, the
 * settings, intake or everything) shows. */
export type StreamEvent = { id: number; issue: string | null; kind: string }

/** `factory`: an issue or a setting changed. `cockpit`: the Cockpit's data changed. `feed`: a timeline entry or a
 * notice was added that changed nothing the page shows. `closed`: the service stops. */
export type Change = { channel: 'factory'; issue: string | null; kind: string } | { channel: 'feed'; issue: string | null } | { channel: 'cockpit' | 'closed' }

const KEEP = 200
const MAX_WAIT_S = 25
/** A page that polled this recently is still open: it polls again 50 ms after each answer. */
const WATCHING_MS = 30_000

export function createChanges() {
	const listeners = new Set<(change: Change) => void>()
	const recent: StreamEvent[] = []
	let seq = 0
	let cockpitSeq = 0
	let polls = 0
	let polledAt = 0

	function publish(change: Change) {
		if (change.channel === 'factory') {
			recent.push({ id: ++seq, issue: change.issue, kind: change.kind })
			if (recent.length > KEEP) recent.splice(0, recent.length - KEEP)
		} else if (change.channel === 'cockpit') cockpitSeq++
		for (const listener of [...listeners]) {
			try {
				listener(change)
			} catch {
				listeners.delete(listener)
			}
		}
	}

	function subscribe(listener: (change: Change) => void) {
		listeners.add(listener)
		return () => void listeners.delete(listener)
	}

	/** The factory changes after `after`, answered at once when there are any (or the Cockpit moved past
	 * `cockpitAfter`), else when one comes or `waitSeconds` pass. A cursor from before a restart, or one older than
	 * the changes kept, answers `reset`: the page reloads everything. */
	function poll(after: number, waitSeconds: number, signal?: AbortSignal, cockpitAfter: number | null = null) {
		const restarted = () => after > seq || (cockpitAfter !== null && cockpitAfter > cockpitSeq)
		const answer = () => {
			polledAt = Date.now()
			const reset = restarted() || (after > 0 && recent.length > 0 && recent[0]!.id > after + 1)
			return { seq, cockpitSeq, events: restarted() ? [] : recent.filter((e) => e.id > after), ...(reset && { reset: true }) }
		}
		const waitMs = Math.min(Math.max(waitSeconds, 0), MAX_WAIT_S) * 1000
		const cockpitMoved = cockpitAfter !== null && cockpitSeq > cockpitAfter
		if (restarted() || seq > after || cockpitMoved || waitMs === 0 || signal?.aborted) return Promise.resolve(answer())
		polls++
		return new Promise<ReturnType<typeof answer>>((resolve) => {
			const done = () => {
				polls--
				clearTimeout(timer)
				unsubscribe()
				signal?.removeEventListener('abort', done)
				resolve(answer())
			}
			const timer = setTimeout(done, waitMs)
			const unsubscribe = subscribe((change) => {
				if (change.channel === 'feed' || (change.channel === 'cockpit' && cockpitAfter === null)) return
				done()
			})
			signal?.addEventListener('abort', done, { once: true })
		})
	}

	return {
		publish,
		subscribe,
		poll,
		/** Whether a page is open: one waits on a poll now, or polled within the last 30 seconds. */
		watching: () => polls > 0 || Date.now() - polledAt < WATCHING_MS,
		close() {
			publish({ channel: 'closed' })
			listeners.clear()
		}
	}
}

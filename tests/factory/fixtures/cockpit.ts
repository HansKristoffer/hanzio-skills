// The pure Cockpit builders with the inputs the service always passes filled in, for tests that only care about some.
import {
	buildWakeSnapshot,
	evaluateSnoozeWakes,
	indexOpenPrs,
	joinWorkItems,
	knownTeamKeys,
	prAliasOf,
	type JoinWorkItemsInput,
	type StoredSnoozeRecord,
	type WakeEvaluationContext
} from '../../../.claude/skills/factory/app/cockpit.ts'

type Filled = 'openPrs' | 'previousPrs' | 'digests' | 'notes' | 'follows' | 'now'

/** joinWorkItems over the open PR index of `github`, with no digests, notes or follows unless given. */
export function joinCockpit(input: Omit<JoinWorkItemsInput, Filled> & Partial<Pick<JoinWorkItemsInput, Filled>>) {
	const previousPrs = input.previousPrs ?? new Map()
	return joinWorkItems({
		digests: new Map(),
		notes: [],
		follows: [],
		now: Date.now(),
		...input,
		previousPrs,
		openPrs: input.openPrs ?? indexOpenPrs(input.github, { workspaces: input.workspaces, teamKeys: knownTeamKeys(input.linear, input.workspaces), previousPrs })
	})
}

/** A wake context whose open PRs are `github`'s as given, merge readiness included. */
function wakeContext(ctx: Omit<WakeEvaluationContext, 'openPrs'>): WakeEvaluationContext {
	return { ...ctx, openPrs: new Map((ctx.github?.openPrs ?? []).map((p) => [prAliasOf(p.repo, p.number), p])) }
}

export const snapshotFor = (aliases: string[], ctx: Omit<WakeEvaluationContext, 'openPrs'>) => buildWakeSnapshot(aliases, wakeContext(ctx))

export const wakesFor = (snoozes: StoredSnoozeRecord[], ctx: Omit<WakeEvaluationContext, 'openPrs'>, now: number) => evaluateSnoozeWakes(snoozes, wakeContext(ctx), now)

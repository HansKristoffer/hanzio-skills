export const head = 'a'.repeat(40)
export const green = { ...job(1, 'SUCCESS'), name: 'Build' }
export function commitChecks(oid = head, nodes: unknown[] = [{ context: 'Build', isRequired: true, state: 'SUCCESS' }], state = 'SUCCESS', hasPreviousPage = false) {
	return { nodes: [{ commit: { oid, statusCheckRollup: { state, contexts: { nodes, pageInfo: { hasPreviousPage } } } } }] }
}

export function job(runNumber: number, conclusion: string | null, workflow = 'ci', runAttempt = 1) {
	const status = conclusion ? 'COMPLETED' : 'IN_PROGRESS'
	return {
		name: 'Test', isRequired: true, status, conclusion, detailsUrl: `https://github.com/acme/app/actions/runs/${runNumber}`,
		checkSuite: {
			commit: { oid: head }, repository: { nameWithOwner: 'acme/app' }, status, conclusion,
			workflowRun: { id: 'run' + runNumber, event: 'pull_request', runNumber, runAttempt, workflow: { id: workflow, name: 'CI' } }
		}
	}
}
export const quota = {
	context: 'Vercel - app', state: 'FAILURE', isRequired: true, targetUrl: 'https://vercel.com/acme/app',
	description: 'Deployment rate limited. Try again in 5 minutes.'
}

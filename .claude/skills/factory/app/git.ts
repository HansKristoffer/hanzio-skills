// What the service needs to know about a repository: its name, its main checkout, its default
// branch, and the factory.config.yaml on that branch. The file is read from the default branch on
// origin, never from a thread's worktree, so an issue's own branch cannot change its rules.
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { sh, shAsync } from './env.ts'
import { validate, type PartialSettings } from './settings.ts'

const CONFIG_FILE = 'factory.config.yaml'

type RepoInfo = { repo: string; root: string; hasOrigin: boolean }
export type ConfigRead = { file: PartialSettings | null; error?: string; offline?: boolean }

/** Never block on an interactive credential or SSH host-key prompt. */
const gitEnv = () => ({
	GIT_TERMINAL_PROMPT: '0',
	GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes'
})
/** git in `cwd`, never prompting; never throws. */
export const git = (cwd: string, args: string[], stdin?: string) => sh(['git', ...args], { cwd, env: gitEnv(), stdin })
const gitAsync = (cwd: string, args: string[], timeoutMs?: number) => shAsync(['git', ...args], { cwd, env: gitEnv(), timeoutMs })

/** git's output, or an error naming the command and what git said. */
export function gitMust(cwd: string, args: string[], stdin?: string) {
	const result = git(cwd, args, stdin)
	if (!result.ok) throw new Error(`git ${args.slice(0, 2).join(' ')}: ${result.err || result.out || 'failed'}`)
	return result.out
}

const CONFIG_CACHE_MS = 30_000
const configCache = new Map<string, { fp: string; at: number; branch: string | null; config: ConfigRead }>()
const configInflight = new Map<string, Promise<{ branch: string | null; config: ConfigRead }>>()

/** Resolves a checkout's common git directory without spawning git. Returns null when the path is not a checkout. */
function resolveGitDir(root: string): string | null {
	try {
		const dot = join(root, '.git')
		const st = statSync(dot)
		if (st.isDirectory()) return dot
		if (st.isFile()) {
			const match = readFileSync(dot, 'utf8').match(/^gitdir:\s*(.+)$/m)
			if (!match) return null
			const target = match[1]!.trim()
			const gitDir = isAbsolute(target) ? target : resolve(root, target)
			try {
				const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim()
				if (common) return isAbsolute(common) ? common : resolve(gitDir, common)
			} catch {}
			return gitDir
		}
	} catch {
		return null
	}
	return null
}

/** Fast nanosecond stat fingerprint over the ref files that affect `defaultRef` and `origin/<default>:factory.config.yaml`. */
function refFingerprint(root: string, branch?: string | null): string | null {
	const gitDir = resolveGitDir(root)
	if (!gitDir) return null
	const paths = [
		gitDir,
		join(gitDir, 'HEAD'),
		join(gitDir, 'packed-refs'),
		join(gitDir, 'refs', 'remotes', 'origin'),
		join(gitDir, 'refs', 'remotes', 'origin', 'HEAD'),
		join(gitDir, 'refs', 'remotes', 'origin', 'main'),
		join(gitDir, 'refs', 'remotes', 'origin', 'master')
	]
	if (branch?.startsWith('origin/')) {
		const tail = branch.slice('origin/'.length)
		if (tail !== 'main' && tail !== 'master') paths.push(join(gitDir, 'refs', 'remotes', 'origin', tail))
	} else if (branch === 'HEAD') {
		try {
			const headText = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
			if (headText.startsWith('ref:')) {
				const target = headText.slice(4).trim()
				if (target) paths.push(join(gitDir, target))
			}
		} catch {}
	}
	let out = ''
	for (const p of paths) {
		try {
			const st = statSync(p, { bigint: true })
			out += `${st.mtimeNs}:${st.size};`
		} catch {
			out += '-;'
		}
	}
	return out
}

const invalidateConfigCache = (root: string) => configCache.delete(root)

/** Nanosecond stat fingerprint of a repo's default ref, for the server's settings response cache. */
export function configRefFingerprint(root: string): string {
	return refFingerprint(root, configCache.get(root)?.branch) ?? ''
}

/** `owner/name` from a GitHub-style remote URL, lowercase. */
function repoName(url: string) {
	const match = url.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/)
	return match?.[1]?.toLowerCase() ?? null
}

export function repoInfo(cwd: string): RepoInfo {
	const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
	if (!common.ok) throw new Error(`${cwd} is not inside a git repository`)
	const root = dirname(common.out)
	const origin = git(root, ['remote', 'get-url', 'origin'])
	const name = origin.ok ? repoName(origin.out) : null
	return { repo: name ?? root.split('/').pop()!.toLowerCase(), root, hasOrigin: origin.ok }
}

/** `repoInfo` without blocking, for background refreshes. The sync one serves server.ts's sync `checkouts()`. */
export async function repoInfoAsync(cwd: string): Promise<RepoInfo> {
	const common = await gitAsync(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
	if (!common.ok) throw new Error(`${cwd} is not inside a git repository`)
	const root = dirname(common.out)
	const origin = await gitAsync(root, ['remote', 'get-url', 'origin'])
	const name = origin.ok ? repoName(origin.out) : null
	return { repo: name ?? root.split('/').pop()!.toLowerCase(), root, hasOrigin: origin.ok }
}

/** The default branch as a ref to read: `origin/<name>`, or HEAD for a repository with no origin. */
export function defaultRef(root: string) {
	const head = git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
	if (head.ok && head.out) return head.out
	if (git(root, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']).ok) return 'origin/main'
	if (git(root, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/master']).ok) return 'origin/master'
	return git(root, ['remote', 'get-url', 'origin']).ok ? 'origin/main' : 'HEAD'
}

/** Fetches the default branch. Returns false when the fetch failed, such as offline. */
export async function fetchDefault(root: string) {
	const ref = await defaultRefAsync(root)
	if (!ref.startsWith('origin/')) return true
	const branch = ref.slice('origin/'.length)
	const ok = (await gitAsync(root, ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`])).ok
	invalidateConfigCache(root)
	return ok
}

/** `defaultRef` without blocking. The sync one serves server.ts's sync stage briefs. */
async function defaultRefAsync(root: string): Promise<string> {
	const head = await gitAsync(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
	if (head.ok && head.out) return head.out
	if ((await gitAsync(root, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'])).ok) return 'origin/main'
	if ((await gitAsync(root, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/master'])).ok) return 'origin/master'
	return (await gitAsync(root, ['remote', 'get-url', 'origin'])).ok ? 'origin/main' : 'HEAD'
}

/**
 * The default branch and the factory.config.yaml on it, fetching the branch first when asked. Reading every checkout's
 * file takes hundreds of milliseconds on a machine with dozens of checkouts, so a read is kept until a ref file that
 * names the branch changes, or 30 seconds pass.
 */
export async function readConfig(root: string, options: { fetch: boolean }): Promise<{ branch: string | null; config: ConfigRead }> {
	const offline = options.fetch && !(await fetchDefault(root))
	const read = await readConfigCached(root)
	return offline ? { ...read, config: { ...read.config, offline } } : read
}

async function readConfigCached(root: string): Promise<{ branch: string | null; config: ConfigRead }> {
	const cached = configCache.get(root)
	const fp = refFingerprint(root, cached?.branch)
	if (cached && fp && cached.fp === fp && Date.now() - cached.at < CONFIG_CACHE_MS) return { branch: cached.branch, config: cached.config }
	const inflight = configInflight.get(root)
	if (inflight) return inflight
	const req = (async () => {
		let branch: string | null = null
		let config: ConfigRead = { file: null }
		try {
			branch = await defaultRefAsync(root)
			const shown = await gitAsync(root, ['show', `${branch}:${CONFIG_FILE}`])
			config = shown.ok ? parseConfig(shown.out) : { file: null }
		} catch (error) {
			config = { file: null, error: (error as Error).message }
		}
		const afterFp = refFingerprint(root, branch)
		if (afterFp) configCache.set(root, { fp: afterFp, at: Date.now(), branch, config })
		return { branch, config }
	})()
	configInflight.set(root, req)
	try {
		return await req
	} finally {
		if (configInflight.get(root) === req) configInflight.delete(root)
	}
}

/** Parses the text of factory.config.yaml. Empty or comments only is no file; anything else must validate whole. */
export function parseConfig(text: string): ConfigRead {
	let parsed: unknown
	try {
		parsed = Bun.YAML.parse(text)
	} catch (error) {
		return { file: null, error: `${CONFIG_FILE}: ${(error as Error).message}` }
	}
	if (parsed === null || parsed === undefined) return { file: null }
	if (typeof parsed !== 'object' || Array.isArray(parsed)) {
		return { file: null, error: `${CONFIG_FILE}: must be a mapping` }
	}
	try {
		return { file: validate(parsed, CONFIG_FILE, 'file') }
	} catch (error) {
		return { file: null, error: `${CONFIG_FILE}: ${(error as Error).message}` }
	}
}

/** The first of `<prefix>/<slug>`, `-2`, `-3`... that neither origin nor the checkout has. */
export async function freeBranch(root: string, slug: string, prefix = 'factory') {
	const base = `${prefix}/${slug}`
	const [listed, local] = await Promise.all([
		gitAsync(root, ['ls-remote', '--heads', 'origin', `${base}*`]),
		gitAsync(root, ['for-each-ref', '--format=%(refname:short)', `refs/heads/${base}*`])
	])
	const taken = new Set([
		...(listed.ok ? listed.out.split('\n').map((line) => line.split('refs/heads/')[1]) : []),
		...(local.ok ? local.out.split('\n') : [])
	].filter(Boolean))
	if (!taken.has(base)) return base
	for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`
}

export function slugify(title: string, fallback = 'issue') {
	const slug = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-|-$/g, '')
		.slice(0, 40)
		.replace(/-$/, '')
	return slug || fallback
}

const UNSAFE_BRANCH_RE = /[\x00-\x20\x7f~^:?*[\]\\]|\.\.|@\{|\/\.|\.$|\/\/|\.lock(?:\/|$)/

/** Strict git ref sanity check preventing flag injection and malformed branch names. */
export function isSafeBranchName(raw: string | null | undefined): raw is string {
	if (!raw || raw.length > 200) return false
	if (raw === '@' || raw.startsWith('-') || raw.startsWith('.') || raw.startsWith('/') || raw.endsWith('/')) return false
	return !UNSAFE_BRANCH_RE.test(raw)
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Finds an existing branch (remote or local, newest commit first) matching a Linear identifier like TEAM-120. */
export async function findIssueBranch(root: string, identifier: string): Promise<{ branch: string; remote: boolean } | null> {
	const id = identifier.trim().toUpperCase()
	if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(id)) return null
	const matcher = new RegExp(`(?:^|[/_.\\-])${escapeRegExp(id)}(?:$|[/_.\\-])`, 'i')
	const skip = new Set(['main', 'master', 'head', 'origin/head', 'origin/main', 'origin/master'])

	// Check local & already-fetched remote tracking refs sorted newest commit first.
	const refs = await gitAsync(root, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads', 'refs/remotes/origin'])
	if (refs.ok && refs.out) {
		for (const raw of refs.out.split('\n').map((s) => s.trim()).filter(Boolean)) {
			if (skip.has(raw.toLowerCase())) continue
			const remote = raw.startsWith('origin/')
			const branch = remote ? raw.slice('origin/'.length) : raw
			if (!isSafeBranchName(branch)) continue
			if (matcher.test(branch)) return { branch, remote }
		}
	}

	// Also check un-fetched branches on origin so remote-only branches created on another machine are found.
	const listed = await gitAsync(root, ['ls-remote', '--heads', 'origin'])
	if (listed.ok && listed.out) {
		for (const line of listed.out.split('\n')) {
			const ref = line.split('\t')[1]?.trim() ?? ''
			if (!ref.startsWith('refs/heads/')) continue
			const branch = ref.slice('refs/heads/'.length)
			if (!isSafeBranchName(branch) || skip.has(branch.toLowerCase())) continue
			if (matcher.test(branch)) return { branch, remote: true }
		}
	}
	return null
}

export type ResolvedWorktreeBranch = {
	base: string
	branch: string
	strategy: 'existing-branch' | 'from-main' | 'stacked'
	sourceBranch: string | null
	existingLocalConflict: boolean
	offline: boolean
}

/**
 * Resolves the base ref and branch name for launching a T3 worktree thread:
 * - `stack`: branches a fresh PR branch on top of `targetBranch` (preferring `origin/<targetBranch>`).
 * - `main`: fetches default branch and creates a fresh branch from `origin/<default>`.
 * - `auto` / `existing`: reuses `targetBranch` (e.g. PR headRef) or a branch matching `linearIdentifier`;
 *   when `auto` finds no existing branch, falls back cleanly to a fresh branch from `origin/<default>`.
 */
export async function resolveWorktreeBranch(
	root: string,
	opts: {
		mode: 'auto' | 'existing' | 'main' | 'stack'
		targetBranch?: string | null
		linearIdentifier?: string | null
		title: string
	}
): Promise<ResolvedWorktreeBranch> {
	const hasOrigin = (await gitAsync(root, ['remote', 'get-url', 'origin'])).ok
	const slugSeed = opts.linearIdentifier ? `${opts.linearIdentifier}-${opts.title}` : opts.title
	const fetchBranch = async (name: string): Promise<{ ok: boolean; missingRemote: boolean }> => {
		if (!hasOrigin) return { ok: true, missingRemote: false }
		// Leading '+' ensures rebased/force-pushed PR branches update remote-tracking refs cleanly instead of staying stale.
		const res = await gitAsync(root, ['fetch', '--quiet', 'origin', `+refs/heads/${name}:refs/remotes/origin/${name}`])
		if (res.ok) return { ok: true, missingRemote: false }
		const missingRemote = /couldn't find remote ref/i.test(res.err)
		return { ok: false, missingRemote }
	}
	const refExists = async (ref: string) => (await gitAsync(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).ok

	if (opts.mode === 'stack') {
		const parent = opts.targetBranch?.trim() ?? ''
		if (!isSafeBranchName(parent)) throw new Error('targetBranch is required to stack a new PR')
		const fetched = await fetchBranch(parent)
		const base = !fetched.missingRemote && (await refExists(`refs/remotes/origin/${parent}`))
			? `origin/${parent}`
			: (await refExists(`refs/heads/${parent}`))
				? parent
				: null
		if (!base) throw new Error(`Base branch "${parent}" was not found locally or on origin`)
		const branch = await freeBranch(root, slugify(slugSeed, 'stack'), 't3')
		return { base, branch, strategy: 'stacked', sourceBranch: parent, existingLocalConflict: false, offline: !fetched.ok && !fetched.missingRemote }
	}

	if (opts.mode !== 'main') {
		let candidate: string | null = opts.targetBranch?.trim() || null
		if (candidate && !isSafeBranchName(candidate)) throw new Error(`Invalid branch name "${candidate}"`)
		if (!candidate && opts.linearIdentifier) {
			candidate = (await findIssueBranch(root, opts.linearIdentifier))?.branch ?? null
		}
		if (candidate) {
			const fetched = await fetchBranch(candidate)
			const hasRemote = !fetched.missingRemote && (await refExists(`refs/remotes/origin/${candidate}`))
			const hasLocal = await refExists(`refs/heads/${candidate}`)
			if (hasRemote || hasLocal) {
				const base = hasRemote ? `origin/${candidate}` : candidate
				// If a local branch with the exact same name already exists, allocate a fresh local branch name
				// so `t3 thread start --worktree <base> --branch <name>` never fails with "branch already exists".
				const branch = hasLocal ? await freeBranch(root, slugify(candidate.replace(/^t3\//, ''), 'thread'), 't3') : candidate
				return {
					base,
					branch,
					strategy: 'existing-branch',
					sourceBranch: candidate,
					existingLocalConflict: hasLocal,
					offline: !fetched.ok && !fetched.missingRemote
				}
			}
			if (opts.mode === 'existing') {
				throw new Error(`Branch "${candidate}" was not found locally or on origin`)
			}
		} else if (opts.mode === 'existing') {
			throw new Error('No existing branch found for this issue')
		}
	}

	const fetched = await fetchDefault(root)
	const base = await defaultRefAsync(root)
	const branch = await freeBranch(root, slugify(slugSeed, 'thread'), 't3')
	return { base, branch, strategy: 'from-main', sourceBranch: null, existingLocalConflict: false, offline: !fetched }
}

const MAX_BASE_MERGES = 10
const BASE_MERGE_FALSE_TTL_MS = 30_000
const BASE_MERGE_CACHE_MAX = 500
const baseMergeCache = new Map<string, { ok: boolean; at: number }>()

/** True when `head` was reached from `fromCommit` strictly through one or more clean, conflict-free
 * merges of `base` with no overlapping changed files and no extra code edits in the merge commits. */
export function isCleanBaseMerge(root: string, fromCommit: string | null | undefined, head: string, base: string): boolean {
	if (!fromCommit || !head || !base) return false
	if (fromCommit === head) return true
	const cacheKey = `${root}\0${fromCommit}\0${head}\0${base}`
	const hit = baseMergeCache.get(cacheKey)
	if (hit && (hit.ok || Date.now() - hit.at < BASE_MERGE_FALSE_TTL_MS)) {
		return hit.ok
	}
	const remember = (ok: boolean) => {
		if (baseMergeCache.has(cacheKey)) baseMergeCache.delete(cacheKey)
		baseMergeCache.set(cacheKey, { ok, at: Date.now() })
		while (baseMergeCache.size > BASE_MERGE_CACHE_MAX) {
			const oldest = baseMergeCache.keys().next().value
			if (oldest !== undefined) baseMergeCache.delete(oldest)
		}
		return ok
	}
	const target = git(root, ['rev-parse', '--verify', '--quiet', `${fromCommit}^{commit}`])
	const tip = git(root, ['rev-parse', '--verify', '--quiet', `${head}^{commit}`])
	if (!target.ok || !tip.ok) return remember(false)
	if (target.out === tip.out) return remember(true)

	const remoteBase = `refs/remotes/origin/${base}`
	const localBase = `refs/heads/${base}`
	const baseRef = git(root, ['rev-parse', '--verify', '--quiet', `${remoteBase}^{commit}`]).ok
		? remoteBase
		: git(root, ['rev-parse', '--verify', '--quiet', `${localBase}^{commit}`]).ok
			? localBase
			: null
	if (!baseRef) return remember(false)

	let cur = tip.out
	for (let step = 0; step < MAX_BASE_MERGES && cur !== target.out; step++) {
		const listed = git(root, ['rev-list', '--parents', '-n', '1', cur])
		if (!listed.ok) return remember(false)
		const parts = listed.out.split(/\s+/).filter(Boolean)
		if (parts.length !== 3) return remember(false)
		const [, p1, p2] = parts as [string, string, string]

		// Second parent must be a commit on the base branch, not another feature branch.
		if (!git(root, ['merge-base', '--is-ancestor', p2, baseRef]).ok) return remember(false)

		const mb = git(root, ['merge-base', p1, p2])
		if (!mb.ok || !mb.out) return remember(false)

		// --no-renames reports both old and new paths so a rename cannot mask an overlap.
		const prDiff = git(root, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', mb.out, p1])
		const baseDiff = git(root, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', mb.out, p2])
		if (!prDiff.ok || !baseDiff.ok) return remember(false)
		const prFiles = new Set(prDiff.out.split('\n').filter(Boolean))
		for (const file of baseDiff.out.split('\n').filter(Boolean)) {
			if (prFiles.has(file)) return remember(false)
		}

		// A clean 3-way merge produces a single tree identical to the merge commit's tree.
		const merged = git(root, ['merge-tree', '--write-tree', p1, p2])
		if (!merged.ok) return remember(false)
		const cleanTree = merged.out.split('\n')[0]?.trim()
		const actualTree = git(root, ['rev-parse', `${cur}^{tree}`])
		if (!actualTree.ok || actualTree.out !== cleanTree) return remember(false)

		cur = p1
	}
	return remember(cur === target.out)
}

/** One open PR of a stack: its branch, the head GitHub reports for it, and the branch of the layer it sits on (none for the bottom). */
export type StackLayer = { branch: string; headOid: string; base?: string }
export type StackRebase =
	| { ok: true; moved: { branch: string; from: string; to: string }[] }
	| { ok: false; error: string; conflict: { branch: string; files: string[] } | null }

const SHA40_RE = /^[0-9a-f]{40}$/i
const REBASE_GIT_TIMEOUT_MS = 60_000

/**
 * Moves a stack whose bottom PR sat on a PR that has since merged onto `onto`. The bottom layer drops the merged PR's
 * commits (everything up to its merge base with `mergedHead`, so a squash merge does not replay them), and each layer
 * above drops the old head of the layer it names as `base`, which comes before it in `layers`. The rebases run in a
 * throwaway detached worktree with hooks off, so the checkout and its local branches stay as they are. Every moved
 * branch goes up in one atomic push with a lease on the head it had, or none does; a conflict pushes nothing and names
 * the files.
 */
export async function rebaseStackOnto(
	root: string,
	opts: { onto: string; mergedHead: string; parentNumber?: number; mergeCommitOid?: string | null; layers: StackLayer[] }
): Promise<StackRebase> {
	const { onto, mergedHead, parentNumber, mergeCommitOid, layers } = opts
	const fail = (error: string, conflict: { branch: string; files: string[] } | null = null): StackRebase => ({ ok: false, error, conflict })
	if (!layers.length) return fail('no branches to rebase')
	if (!SHA40_RE.test(mergedHead)) return fail('merged PR head commit is not a valid commit SHA')
	if (mergeCommitOid && !SHA40_RE.test(mergeCommitOid)) return fail('merged PR merge commit is not a valid commit SHA')
	for (const name of [onto, ...layers.map((l) => l.branch)]) if (!isSafeBranchName(name)) return fail(`${name} is not a valid branch name`)
	for (const l of layers) if (!SHA40_RE.test(l.headOid)) return fail(`${l.branch} head commit is not a valid commit SHA`)
	const quiet = ['-c', 'core.hooksPath=/dev/null']
	const run = (cwd: string, args: string[]) => gitAsync(cwd, [...quiet, ...args], REBASE_GIT_TIMEOUT_MS)
	const hasCommit = async (cwd: string, sha: string) => (await run(cwd, ['cat-file', '-e', `${sha}^{commit}`])).ok
	const isAncestor = async (cwd: string, ancestor: string, descendant: string) =>
		(await run(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])).ok

	const fetchBranches = [...new Set([onto, ...layers.map((l) => l.branch)])]
	const refspecs = fetchBranches.map((b) => `+refs/heads/${b}:refs/remotes/origin/${b}`)
	const fetched = await run(root, ['fetch', '--quiet', 'origin', ...refspecs])
	invalidateConfigCache(root)
	if (!fetched.ok) return fail(`could not fetch from origin: ${fetched.err || fetched.out}`)
	for (const l of layers) {
		const tip = await run(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${l.branch}^{commit}`])
		if (!tip.ok || tip.out.toLowerCase() !== l.headOid.toLowerCase()) {
			return fail(`${l.branch} moved to ${tip.out.slice(0, 7) || 'nothing'} since Cockpit read it; refresh and try again`)
		}
	}
	if (!(await hasCommit(root, mergedHead))) {
		// The merged PR's last head is usually in the branch's history; fetch it by id, else by its GitHub pull ref.
		await run(root, ['fetch', '--quiet', 'origin', mergedHead])
		if (!(await hasCommit(root, mergedHead)) && parentNumber && Number.isInteger(parentNumber) && parentNumber > 0) {
			await run(root, ['fetch', '--quiet', 'origin', `refs/pull/${parentNumber}/head`])
		}
		if (!(await hasCommit(root, mergedHead))) return fail(`commit ${mergedHead.slice(0, 7)} of the merged PR is not on origin`)
	}
	let ontoTip = await run(root, ['rev-parse', '--verify', `refs/remotes/origin/${onto}^{commit}`])
	if (!ontoTip.ok) return fail(`origin has no ${onto} branch`)
	if (mergeCommitOid && !(await isAncestor(root, mergeCommitOid, ontoTip.out))) {
		// Right after a merge, origin may briefly lag behind the REST response: wait once and re-fetch before failing.
		await Bun.sleep(500)
		await run(root, ['fetch', '--quiet', 'origin', `+refs/heads/${onto}:refs/remotes/origin/${onto}`])
		invalidateConfigCache(root)
		ontoTip = await run(root, ['rev-parse', '--verify', `refs/remotes/origin/${onto}^{commit}`])
		if (!ontoTip.ok || !(await isAncestor(root, mergeCommitOid, ontoTip.out))) {
			return fail(`origin/${onto} does not contain merge commit ${mergeCommitOid.slice(0, 7)} yet; refresh and try again`)
		}
	}

	const dir = mkdtempSync(join(tmpdir(), 'factory-rebase-'))
	try {
		const added = await run(root, ['worktree', 'add', '--quiet', '--detach', dir, layers[0]!.headOid])
		if (!added.ok) return fail(`could not create a worktree: ${added.err || added.out}`)
		const heads: string[] = []
		for (const [i, l] of layers.entries()) {
			const under = i === 0 ? -1 : layers.findIndex((b, j) => j < i && b.branch === l.base)
			if (i > 0 && under < 0) return fail(`${l.branch} is not stacked on a branch rebased before it`)
			const target = under < 0 ? ontoTip.out : heads[under]!
			const below = under < 0 ? mergedHead : layers[under]!.headOid
			const against = under < 0 ? onto : l.base!
			const mbBelow = await run(dir, ['merge-base', l.headOid, below])
			if (!mbBelow.ok || !mbBelow.out) return fail(`${l.branch} shares no history with ${under < 0 ? 'the merged PR' : l.base}`)
			// Already on top of its new base, as after a rebase someone else pushed: nothing to move.
			if (await isAncestor(dir, target, l.headOid)) {
				heads.push(l.headOid)
				continue
			}
			// If the branch already moved past `below` (e.g. already rebased onto `onto` before newer commits landed),
			// cut at its merge-base with `target` so we never replay already-merged commits from `onto`.
			let cut = mbBelow.out
			const mbTarget = await run(dir, ['merge-base', l.headOid, target])
			if (mbTarget.ok && mbTarget.out && mbTarget.out !== mbBelow.out && (await isAncestor(dir, mbBelow.out, mbTarget.out))) {
				cut = mbTarget.out
			}
			const count = await run(dir, ['rev-list', '--count', `${cut}..${l.headOid}`])
			if (count.ok && count.out === '0') {
				return fail(`${l.branch} has no commits above ${under < 0 ? 'the merged PR' : l.base}; close it instead of rebasing`)
			}
			if (!(await run(dir, ['checkout', '--quiet', '--detach', l.headOid])).ok) return fail(`could not check out ${l.branch}`)
			const rebased = await run(dir, ['rebase', '--quiet', '--no-autosquash', '--no-update-refs', '--onto', target, cut])
			if (!rebased.ok) {
				const unmerged = await run(dir, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U'])
				await run(dir, ['rebase', '--abort'])
				const files = unmerged.out.split('\n').filter(Boolean)
				return fail(files.length ? `${l.branch} conflicts with ${against}` : `rebasing ${l.branch} failed: ${rebased.err || rebased.out}`, files.length ? { branch: l.branch, files } : null)
			}
			const head = await run(dir, ['rev-parse', 'HEAD'])
			if (!head.ok) return fail(`could not read the rebased head of ${l.branch}`)
			heads.push(head.out)
		}
		const moved = layers.map((l, i) => ({ branch: l.branch, from: l.headOid, to: heads[i]! })).filter((m) => m.from !== m.to)
		if (!moved.length) return { ok: true, moved }
		const pushed = await run(dir, [
			'push', '--quiet', '--atomic',
			...moved.map((m) => `--force-with-lease=refs/heads/${m.branch}:${m.from}`),
			'origin',
			...moved.map((m) => `${m.to}:refs/heads/${m.branch}`)
		])
		if (!pushed.ok) return fail(`push was refused: ${pushed.err || pushed.out}`)
		return { ok: true, moved }
	} finally {
		await run(root, ['worktree', 'remove', '--force', dir])
		rmSync(dir, { recursive: true, force: true })
		await run(root, ['worktree', 'prune'])
	}
}

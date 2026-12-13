import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { PolicyFileError } from '../guard/project-policy.js'
import type { NetworkPolicy } from '../guard/network-policy.js'
import type { NetworkDenial } from '../network/session.js'
import type { ChangeReport } from '../session/change.js'
import type { RestartPreview } from '../session/preview.js'
import { boundPanelActivity, boundPanelOverload, loadRunningActivity, runningBlockedFiles, runningOverload, type PanelActivity, type PanelOverload } from './activity.js'
import { modeConfirmation, offerableTargets, saveNetworkAllow, saveNetworkMode, summariseDenials } from './network.js'
import { blockedFileAllow, cleanGitMode, cleanRelative, draftBeforeRights, draftConflict, listFolder, loadPanelPolicy, policyProblem, policyText, readPanelPolicyObject, RightsError, sameRights, saveDraftChanges, saveGitMode, saveRights, validateDraftRights, type DraftRightsChange, type GitMode, type PanelPreset, type Rights } from './rights.js'

// A session's rule changes only through this private Unix socket, which the dashboard reaches after
// verifying the session's process. The socket file's permissions (0600, in a 0700 state directory the
// shell cannot see) are the authority, so there is no token and no TCP listener per session: a session
// opens no port for control at all.

export interface PanelNetwork {
  applied: NetworkPolicy | null
  denials: readonly NetworkDenial[]
}

export interface ControlServerOptions {
  projectRoot: string
  preset?: PanelPreset
  appliedPolicy: () => string
  /** The session was started with --git commit, which outlasts every restart and overrides the file. */
  gitFlag?: boolean
  agent: () => string | null
  onApply: () => void
  change?: () => ChangeReport
  applyLive?: () => boolean
  preview?: () => RestartPreview | null
  // The Unix socket the dashboard talks to. It lives in the 0700 state directory the shell cannot see.
  controlSocket: string
  // False until the shell is up: a policy file rewritten while the view is still being laid down is not the file the view pinned, so the start refuses it. Edits wait.
  ready?: () => boolean
  network?: () => PanelNetwork | null
  activity?: () => PanelActivity
  overload?: () => PanelOverload | null
}

export interface ControlServer {
  close: () => Promise<void>
}

const MAX_BODY = 8 * 1024

function fallbackChange(pending: boolean): ChangeReport {
  return pending ? { kind: 'restart', reasons: ['the rules changed'], added: [] } : { kind: 'none', reasons: [], added: [] }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return reject(new RightsError('the request must be JSON'))
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        if (size - chunk.length <= MAX_BODY) reject(new RightsError('the request is too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}')
        if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not an object')
        resolve(value as Record<string, unknown>)
      } catch {
        reject(new RightsError('the request is not valid JSON'))
      }
    })
    req.on('error', reject)
  })
}

function flag(body: Record<string, unknown>, name: string): boolean {
  if (typeof body[name] !== 'boolean') throw new RightsError(`"${name}" must be true or false`)
  return body[name] as boolean
}

export async function startControlServer(options: ControlServerOptions): Promise<ControlServer> {
  // File and Git changes from the dashboard are staged here, in this session's memory, and reach
  // .vajra.json only when the person saves the reviewed batch (which then restarts the shell).
  // The snapshot the batch started from is kept beside it, so a save that would overwrite a change
  // made outside the dashboard in the meantime is refused instead. Discarding is simply forgetting
  // this state; nothing was ever written. It lives and dies with this session process.
  interface Draft {
    baseTop: Record<string, unknown>
    rights: DraftRightsChange[]
    git: { from: GitMode; to: GitMode } | null
  }
  const MAX_DRAFT_RIGHTS = 1000
  let draft: Draft | null = null

  function clearDraftIfEmpty(): void {
    if (draft !== null && draft.rights.length === 0 && draft.git === null) draft = null
  }

  function snapshotTop(): Record<string, unknown> {
    try {
      return JSON.parse(JSON.stringify(readPanelPolicyObject(options.projectRoot, options.preset))) as Record<string, unknown>
    } catch (error) {
      throw new RightsError(`the current policy is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function ensureDraft(): Draft {
    if (draft === null) draft = { baseTop: snapshotTop(), rights: [], git: null }
    return draft
  }

  function currentConflict(): string | null {
    if (draft === null) return null
    let currentTop: Record<string, unknown>
    try {
      currentTop = readPanelPolicyObject(options.projectRoot, options.preset)
    } catch {
      return 'The .vajra.json on disk has changed and cannot be read, so these unsaved changes cannot be saved safely. Discard them, fix the file, then make the changes again.'
    }
    return draftConflict(draft.baseTop, currentTop, draft.rights, draft.git?.to ?? null)
  }

  function draftView(): Record<string, unknown> | null {
    if (draft === null || (draft.rights.length === 0 && draft.git === null)) return null
    const reasons: string[] = []
    if (draft.rights.some(change => change.path === '')) reasons.push('rights changed (the project defaults)')
    if (draft.rights.some(change => change.path !== '')) reasons.push('rights changed (a path rule)')
    if (draft.git !== null) reasons.push('git access changed')
    return {
      rights: draft.rights.map(change => ({ path: change.path, isDir: change.isDir, before: change.before, after: change.after })),
      git: draft.git,
      reasons,
      conflict: currentConflict(),
    }
  }

  // Saving "read-only" would change the file and leave the shell able to commit, so it is refused
  // with the reason rather than accepted and ignored.
  function refuseReadOnlyUnderFlag(mode: unknown): void {
    if (options.gitFlag && mode === 'read-only') throw new RightsError('this session was started with --git commit, so commits stay allowed until it ends; start it again without the flag to make git read-only')
  }

  // Staging one path's rights with the session: the one place a ticked box and a blocked-file
  // allow both end up, so both are validated, conflict-checked and held unsaved the same way.
  function stageDraftRights(rawPath: unknown, isDir: boolean, desired: Rights): string {
    const rel = validateDraftRights(options.projectRoot, rawPath, isDir, desired, options.preset)
    const beforeNow = draftBeforeRights(options.projectRoot, rel, isDir, options.preset)
    const existing = draft?.rights.find(change => change.path === rel)
    // Back to the rights on disk: the change is unstaged, unless a folder above it is also
    // staged (then this path's own rule is what keeps its rights when that folder saves).
    const stagedAncestor = draft?.rights.some(change => change.path !== rel && (change.path === '' || rel.startsWith(`${change.path}/`))) ?? false
    if (existing !== undefined && sameRights(desired, beforeNow) && !stagedAncestor) {
      draft?.rights.splice(draft.rights.indexOf(existing), 1)
    } else if (!sameRights(desired, beforeNow) || (existing !== undefined && stagedAncestor)) {
      const staged = ensureDraft()
      if (existing === undefined && staged.rights.length >= MAX_DRAFT_RIGHTS) throw new RightsError('too many unsaved changes are already staged')
      const change: DraftRightsChange = { path: rel, isDir, before: existing?.before ?? beforeNow, after: desired }
      if (existing === undefined) staged.rights.push(change)
      else staged.rights[staged.rights.indexOf(existing)] = change
    }
    clearDraftIfEmpty()
    return rel
  }

  // The shared ending of apply and of saving a draft: restart only when the change on disk needs
  // one, take a live network change live when the session can, and say which happened.
  function respondApply(res: ServerResponse, extra: Record<string, unknown> = {}): void {
    // With no change report from the session, applying (or saving a batch) restarts, as it always
    // has: the caller asked for the on-disk rules to take effect.
    const change = options.change?.() ?? fallbackChange(true)
    if (change.kind === 'none') return send(res, 200, { ok: true, restarted: false, ...extra })
    if (change.kind === 'live' && options.applyLive?.() === true) return send(res, 200, { ok: true, restarted: false, live: true, ...extra })
    send(res, 202, { ok: true, restarted: true, ...extra })
    options.onApply()
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' })

    try {
      if (req.method === 'POST' && options.ready?.() === false) {
        return send(res, 409, { error: 'the shell is still starting; try again in a moment' })
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const problem = policyProblem(options.projectRoot, options.preset)
        let git: 'read-only' | 'commit' = 'read-only'
        try { git = loadPanelPolicy(options.projectRoot, options.preset).git } catch {}
        // The page must show what the shell can do, not only what the file says.
        if (options.gitFlag) git = 'commit'
        const change = options.change?.() ?? fallbackChange(policyText(options.projectRoot) !== options.appliedPolicy())
        const overload = boundPanelOverload(options.overload !== undefined ? options.overload() : runningOverload())
        const staged = draftView()
        // A staged batch restarts the shell when saved, exactly like a change already on disk, so
        // the preview of what resumes and what ends is offered for it too, before anything is saved.
        return send(res, 200, { project: options.projectRoot, git, pending: change.kind !== 'none', change, preview: change.kind === 'restart' || staged !== null ? options.preview?.() ?? null : null, draft: staged, agent: options.agent(), problem, overload })
      }
      if (req.method === 'GET' && url.pathname === '/api/list') {
        const rel = cleanRelative(url.searchParams.get('path') ?? '')
        const loaded = loadPanelPolicy(options.projectRoot, options.preset)
        return send(res, 200, { entries: listFolder(options.projectRoot, rel, loaded.config, new Set(loaded.create)), create: rel === '' ? loaded.create.includes('') : undefined, read: rel === '' ? loaded.config.default.read : undefined })
      }
      if (req.method === 'POST' && url.pathname === '/api/rights') {
        const body = await readJson(req)
        const rights: Rights = { read: flag(body, 'read'), write: flag(body, 'write'), delete: flag(body, 'delete'), create: body.create === undefined ? false : flag(body, 'create') }
        saveRights(options.projectRoot, body.path, flag(body, 'isDir'), rights, options.preset)
        return send(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/api/git') {
        const body = await readJson(req)
        refuseReadOnlyUnderFlag(body.git)
        saveGitMode(options.projectRoot, body.git, options.preset)
        return send(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/api/draft/rights') {
        const body = await readJson(req)
        const isDir = flag(body, 'isDir')
        const desired: Rights = { read: flag(body, 'read'), write: flag(body, 'write'), delete: flag(body, 'delete'), create: body.create === undefined ? false : flag(body, 'create') }
        stageDraftRights(body.path, isDir, desired)
        return send(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/api/draft/allow-denied') {
        // One-click allow for a blocked file attempt: like a refused host, the entry must be in
        // this session's own record (a policy evaluation, the kernel's verdict is not observed),
        // and the change it stages is the narrowest rights change that would allow it. Staged
        // only, exactly like a ticked box: nothing reaches .vajra.json until the reviewed batch
        // is saved. Hidden and protected paths get no offer (blockedFileAllow returns null).
        const body = await readJson(req)
        const entryPath = body.path
        const entryOp = body.op
        if (typeof entryPath !== 'string' || typeof entryOp !== 'string') throw new RightsError('this file attempt was not denied to the running shell, so it cannot be allowed from the denied list. Use File permissions for a path that was not denied')
        const recorded = runningBlockedFiles().find(entry => entry.path === entryPath && entry.op === entryOp)
        if (recorded === undefined) throw new RightsError('this file attempt was not denied to the running shell, so it cannot be allowed from the denied list. Use File permissions for a path that was not denied')
        const allow = blockedFileAllow(options.projectRoot, recorded.path, recorded.op, recorded.kind, undefined, options.preset)
        if (allow === null) throw new RightsError('this denied attempt cannot be allowed with a file rule: it is hidden, protected (.git or .vajra.json), or outside the project. Its fix in the Files tab says what to do instead')
        const rel = stageDraftRights(allow.path, allow.isDir, allow.rights)
        return send(res, 200, { ok: true, staged: true, path: rel, isDir: allow.isDir, needed: allow.needed })
      }
      if (req.method === 'POST' && url.pathname === '/api/draft/git') {
        const body = await readJson(req)
        const mode = cleanGitMode(body.git)
        refuseReadOnlyUnderFlag(mode)
        const currentGit = loadPanelPolicy(options.projectRoot, options.preset).git
        if (mode === currentGit) {
          if (draft !== null) draft.git = null
        } else {
          const staged = ensureDraft()
          staged.git = { from: staged.git?.from ?? currentGit, to: mode }
        }
        clearDraftIfEmpty()
        return send(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/api/draft/discard') {
        await readJson(req)
        draft = null
        return send(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/api/draft/save') {
        await readJson(req)
        if (draft === null || (draft.rights.length === 0 && draft.git === null)) return send(res, 200, { ok: true, saved: false, restarted: false })
        const conflict = currentConflict()
        if (conflict !== null) return send(res, 409, { error: `${conflict} Saving is refused until the unsaved changes are discarded.` })
        const staged = draft
        saveDraftChanges(options.projectRoot, staged.rights, staged.git?.to ?? null, options.preset)
        draft = null
        return respondApply(res, { saved: true })
      }
      if (req.method === 'GET' && url.pathname === '/api/network') {
        // Read once: the callback is a snapshot, and calling it twice could mix two moments.
        const state = options.network?.() ?? null
        let pending: NetworkPolicy | null = null
        let problem: string | null = null
        try {
          pending = loadPanelPolicy(options.projectRoot, options.preset).network
        } catch (error) {
          problem = error instanceof Error ? error.message : String(error)
        }
        return send(res, 200, {
          applied: state?.applied ?? null,
          pending,
          problem,
          denials: summariseDenials(state?.denials ?? []),
          confirm: { open: modeConfirmation('open'), restricted: modeConfirmation('restricted') },
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/activity') {
        // Read-only by construction: this route runs no save and writes no file, so polling it cannot change rules; the untrusted names travel only as bounded JSON strings for textContent.
        const activity = options.activity ? options.activity() : loadRunningActivity(options.projectRoot)
        return send(res, 200, boundPanelActivity(activity))
      }
      if (req.method === 'POST' && url.pathname === '/api/network/allow') {
        const body = await readJson(req)
        const network = saveNetworkAllow(options.projectRoot, body.host, options.preset)
        return send(res, 200, { ok: true, network, live: options.applyLive?.() ?? false })
      }
      if (req.method === 'POST' && url.pathname === '/api/network/allow-denied') {
        // One-click allow: the entry must be in the running proxy's denial log as a policy denial and a valid DNS name on port 443. Re-checked here, not trusted from the page.
        const body = await readJson(req)
        const entry = body.host
        const denials = options.network?.()?.denials ?? []
        if (typeof entry !== 'string' || !offerableTargets(denials).has(entry)) {
          throw new RightsError(`this host was not denied to the running shell, so it cannot be allowed from the denial list: ${typeof entry === 'string' ? JSON.stringify(entry) : 'no host'}. Use "add a host" for a host that was not denied`)
        }
        const network = saveNetworkAllow(options.projectRoot, entry, options.preset)
        return send(res, 200, { ok: true, network, live: options.applyLive?.() ?? false })
      }
      if (req.method === 'POST' && url.pathname === '/api/network/mode') {
        const body = await readJson(req)
        const network = saveNetworkMode(options.projectRoot, body.mode, body.confirm, options.preset)
        return send(res, 200, { ok: true, network })
      }
      if (req.method === 'POST' && url.pathname === '/api/apply') {
        await readJson(req)
        const problem = policyProblem(options.projectRoot, options.preset)
        if (problem !== null) return send(res, 409, { error: `the rules cannot be used, so the shell was not restarted: ${problem}` })
        return respondApply(res)
      }
      return send(res, 404, { error: 'not found' })
    } catch (error) {
      if (error instanceof RightsError || error instanceof PolicyFileError) return send(res, 400, { error: error.message })
      return send(res, 500, { error: 'internal error' })
    }
  }

  const path = options.controlSocket
  try {
    const existing = lstatSync(path)
    if (!existing.isSocket()) throw new Error(`refusing to use ${path} as the control socket: it exists and is not a socket`)
    unlinkSync(path)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('refusing')) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'internal error' })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, resolve)
  })
  chmodSync(path, 0o600)
  return {
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      try { unlinkSync(path) } catch {}
    },
  }
}

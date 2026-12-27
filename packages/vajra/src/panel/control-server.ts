import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { PolicyFileError } from '../guard/project-policy.js'
import type { NetworkPolicy } from '../guard/network-policy.js'
import type { NetworkDenial } from '../network/session.js'
import type { ChangeReport } from '../session/change.js'
import type { RestartPreview } from '../session/preview.js'
import { boundPanelActivity, boundPanelOverload, loadRunningActivity, runningBlockedFiles, runningOverload, type PanelActivity, type PanelOverload } from './activity.js'
import { modeConfirmation, networkAllowTop, networkModeTop, networkRemoveTop, offerableTargets, saveNetworkAllow, saveNetworkMode, saveNetworkRemove, summariseDenials } from './network.js'
import { blockedFileAllow, cleanGitMode, cleanRelative, draftBeforeRights, draftBeforeRightsTop, draftConflict, draftTopWith, findInProject, gitTopWith, listFolder, loadPanelPolicy, loadPolicyTop, policyProblem, policyText, readPanelPolicyObject, RightsError, rightsTopWith, sameRights, saveDraftChanges, saveGitMode, saveRights, validateDraftRights, validateDraftRightsTop, type DraftRightsChange, type GitMode, type PanelPreset, type Rights, type SessionPolicyStore } from './rights.js'
import type { ProjectPolicy } from '../guard/project-policy.js'
import { checkSettingName, parseSettingValue, settingDef, SettingsError, type SettingName, type SettingValue } from '../settings/registry.js'
import type { SettingsView } from './settings.js'
import type { Desk } from '../delegate/desk.js'
import { noGrants, type SessionGrants } from '../session/permissions-db.js'

// A session's rule changes only through this private Unix socket, which the dashboard reaches after
// verifying the session's process. The socket file's permissions (0600, in a 0700 state directory the
// shell cannot see) are the authority, so there is no token and no TCP listener per session: a session
// opens no port for control at all.

export interface PanelNetwork {
  applied: NetworkPolicy | null
  /** What the next start would use, with this run's flags and settings applied. */
  pending?: NetworkPolicy | null
  /** A learning run lets every host through, whatever its list says. */
  learning?: boolean
  denials: readonly NetworkDenial[]
}

export interface ControlServerOptions {
  projectRoot: string
  preset?: PanelPreset
  // The production path: the session's own host-side pending policy, held in memory by the shell
  // for the life of the run. When it is given, every read and mutation here works on it and
  // nothing reads or writes the project's .vajra.json. Without it the legacy file behaviour is
  // kept (the helpers the explicit init/learn/undo commands use), which no production session takes.
  sessionPolicyStore?: SessionPolicyStore
  appliedPolicy: () => string
  /** The session was started with --git commit, which outlasts every restart and overrides the pending policy. */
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
  // The session's own settings (see settings/registry.ts): the shell supplies how they are read and changed, and this server only validates what arrives and answers. Without it the routes answer 404.
  settings?: SettingsPort
  // The path rights typed for this session (--allow-edit and the like). They lie over the rules shown here, which the page edits, and a restart keeps them.
  grants?: () => SessionGrants
  // The delegation request waiting for the developer, and the one place it is answered. The agent's own socket is another one, with no way to answer. Without it the routes answer 404.
  delegation?: Pick<Desk, 'pending' | 'decide'> & Partial<Pick<Desk, 'ceiling' | 'revoke' | 'helpers' | 'stop'>>
}

export interface SettingsPort {
  view: () => SettingsView
  // Throws SettingsError for a refusal the person should read. Returns whether the change took effect live or waits for the restart.
  set: (name: SettingName, value: SettingValue) => 'live' | 'restart'
  clear: (name: SettingName) => 'live' | 'restart'
  // True while this session holds its own value for a setting another door also edits (the Git and network mode controls): that door is refused until the value is cleared, so two controls never disagree about one setting.
  overridden: (name: SettingName) => boolean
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
  // the session's pending policy only when the person saves the reviewed batch (which then
  // restarts the shell to apply it). The snapshot the batch started from is kept beside it, so a
  // save that would overwrite a change made in the meantime is refused instead. Discarding is
  // simply forgetting this state; nothing was ever written. It lives and dies with this session.
  interface Draft {
    baseTop: Record<string, unknown>
    rights: DraftRightsChange[]
    git: { from: GitMode; to: GitMode } | null
  }
  const MAX_DRAFT_RIGHTS = 1000
  let draft: Draft | null = null
  const store = options.sessionPolicyStore

  function clearDraftIfEmpty(): void {
    if (draft !== null && draft.rights.length === 0 && draft.git === null) draft = null
  }

  // The pending top the dashboard shows and edits: the session store's, never a file's, when the
  // shell supplied one; the legacy file read only on the path no production session takes.
  function topNow(): Record<string, unknown> {
    if (store !== undefined) return store.get()
    return readPanelPolicyObject(options.projectRoot, options.preset)
  }

  function loadedNow(): ProjectPolicy {
    if (store !== undefined) {
      try {
        return loadPolicyTop(options.projectRoot, store.get())
      } catch (error) {
        if (error instanceof PolicyFileError) throw new RightsError(`the current policy is not usable, so it cannot be edited here: ${error.message}`)
        throw error
      }
    }
    return loadPanelPolicy(options.projectRoot, options.preset)
  }

  function problemNow(): string | null {
    return store !== undefined ? store.problem() : policyProblem(options.projectRoot, options.preset)
  }

  function snapshotTop(): Record<string, unknown> {
    try {
      return JSON.parse(JSON.stringify(topNow())) as Record<string, unknown>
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
      currentTop = topNow()
    } catch {
      return 'The policy has changed and cannot be read, so these unsaved changes cannot be saved safely. Discard them, fix the policy, then make the changes again.'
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

  function refuseWhileOverridden(name: SettingName): void {
    if (options.settings?.overridden(name) === true) throw new RightsError(`${settingDef(name).label} is set for this session in the Settings tab, which wins over this control. Clear it there first`)
  }

  // Saving "read-only" would change the file and leave the shell able to commit, so it is refused
  // with the reason rather than accepted and ignored.
  function refuseReadOnlyUnderFlag(mode: unknown): void {
    if (options.gitFlag && mode === 'read-only') throw new RightsError('this session was started with --git commit, so commits stay allowed until it ends; start it again without the flag to make git read-only')
  }

  // Staging one path's rights with the session: the one place a ticked box and a blocked-file
  // allow both end up, so both are validated, conflict-checked and held unsaved the same way.
  function stageDraftRights(rawPath: unknown, isDir: boolean, desired: Rights): string {
    const rel = store !== undefined
      ? validateDraftRightsTop(options.projectRoot, store.get(), rawPath, isDir, desired)
      : validateDraftRights(options.projectRoot, rawPath, isDir, desired, options.preset)
    const beforeNow = store !== undefined
      ? draftBeforeRightsTop(options.projectRoot, store.get(), rel, isDir)
      : draftBeforeRights(options.projectRoot, rel, isDir, options.preset)
    const existing = draft?.rights.find(change => change.path === rel)
    // Back to the pending policy's rights: the change is unstaged, unless a folder above it is also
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

  // The shared ending of apply and of saving a draft: restart only when the pending change needs
  // one, take a live network change live when the session can, and say which happened.
  function respondApply(res: ServerResponse, extra: Record<string, unknown> = {}): void {
    // With no change report from the session, applying (or saving a batch) restarts, as it always
    // has: the caller asked for the pending rules to take effect.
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
        const problem = problemNow()
        let git: 'read-only' | 'commit' = 'read-only'
        try { git = loadedNow().git } catch {}
        // The page must show what the shell can do, not only what the pending policy says.
        if (options.gitFlag) git = 'commit'
        const change = options.change?.() ?? fallbackChange((store !== undefined ? store.text() : policyText(options.projectRoot)) !== options.appliedPolicy())
        const overload = boundPanelOverload(options.overload !== undefined ? options.overload() : runningOverload())
        const staged = draftView()
        // A staged batch restarts the shell when saved, exactly like a change already on disk, so
        // the preview of what resumes and what ends is offered for it too, before anything is saved.
        return send(res, 200, { project: options.projectRoot, git, pending: change.kind !== 'none', change, preview: change.kind === 'restart' || staged !== null ? options.preview?.() ?? null : null, draft: staged, agent: options.agent(), problem, overload, typed: options.grants?.() ?? noGrants(), delegation: options.delegation?.pending() ?? null, helpers: options.delegation?.helpers?.() ?? [], helpersOn: (options.delegation?.ceiling?.() ?? null) !== null })
      }
      if (req.method === 'GET' && url.pathname === '/api/list') {
        const rel = cleanRelative(url.searchParams.get('path') ?? '')
        const loaded = loadedNow()
        return send(res, 200, { entries: listFolder(options.projectRoot, rel, loaded.config, new Set(loaded.create)), create: rel === '' ? loaded.create.includes('') : undefined, read: rel === '' ? loaded.config.default.read : undefined })
      }
      if (req.method === 'GET' && url.pathname === '/api/find') {
        // Read-only: names matching the search text, and the folders above them as the tree lists
        // them, judged against the same pending policy as /api/list. Nothing is written here.
        const loaded = loadedNow()
        return send(res, 200, findInProject(options.projectRoot, url.searchParams.get('q') ?? '', loaded.config, new Set(loaded.create)))
      }
      if (req.method === 'GET' && url.pathname === '/api/rules') {
        // Read-only: every explicit rule in the session's pending policy, so the dashboard can
        // summarise the whole project without expanding each folder first. Nothing is written here.
        const loaded = loadedNow()
        const create = new Set(loaded.create)
        const rules = Object.entries(loaded.config.files ?? {}).map(([key, perms]) => {
          const isDir = key.endsWith('/')
          return {
            path: isDir ? key.slice(0, -1) : key,
            isDir,
            rights: { read: perms.read === true, write: perms.write === true, delete: perms.delete === true, create: create.has(key) },
          }
        }).sort((a, b) => a.path.localeCompare(b.path))
        const root = loaded.config.default
        return send(res, 200, {
          default: { read: root.read === true, write: root.write === true, delete: root.delete === true, create: create.has('') },
          rules,
        })
      }
      if (req.method === 'POST' && url.pathname === '/api/rights') {
        const body = await readJson(req)
        const rights: Rights = { read: flag(body, 'read'), write: flag(body, 'write'), delete: flag(body, 'delete'), create: body.create === undefined ? false : flag(body, 'create') }
        // The store validates the whole next policy before replacing its own, so a change the
        // shell could not start from is refused here with the pending policy untouched.
        if (store !== undefined) store.replace(rightsTopWith(options.projectRoot, store.get(), body.path, flag(body, 'isDir'), rights))
        else saveRights(options.projectRoot, body.path, flag(body, 'isDir'), rights, options.preset)
        return send(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/api/git') {
        const body = await readJson(req)
        refuseReadOnlyUnderFlag(body.git)
        refuseWhileOverridden('git')
        if (store !== undefined) store.replace(gitTopWith(store.get(), body.git))
        else saveGitMode(options.projectRoot, body.git, options.preset)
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
        // only, exactly like a ticked box: nothing reaches the pending policy until the reviewed
        // batch is saved. Hidden and protected paths get no offer (blockedFileAllow returns null).
        const body = await readJson(req)
        const entryPath = body.path
        const entryOp = body.op
        if (typeof entryPath !== 'string' || typeof entryOp !== 'string') throw new RightsError('this file attempt was not denied to the running shell, so it cannot be allowed from the denied list. Use File permissions for a path that was not denied')
        const recorded = runningBlockedFiles().find(entry => entry.path === entryPath && entry.op === entryOp)
        if (recorded === undefined) throw new RightsError('this file attempt was not denied to the running shell, so it cannot be allowed from the denied list. Use File permissions for a path that was not denied')
        let allow: ReturnType<typeof blockedFileAllow>
        if (store !== undefined) {
          let loaded: ProjectPolicy | undefined
          try { loaded = loadPolicyTop(options.projectRoot, store.get()) } catch { loaded = undefined }
          allow = loaded === undefined ? null : blockedFileAllow(options.projectRoot, recorded.path, recorded.op, recorded.kind, loaded, options.preset)
        } else {
          allow = blockedFileAllow(options.projectRoot, recorded.path, recorded.op, recorded.kind, undefined, options.preset)
        }
        if (allow === null) throw new RightsError('this denied attempt cannot be allowed with a file rule: it is hidden, protected (.git or .vajra.json), or outside the project. Its fix in the Files tab says what to do instead')
        const rel = stageDraftRights(allow.path, allow.isDir, allow.rights)
        return send(res, 200, { ok: true, staged: true, path: rel, isDir: allow.isDir, needed: allow.needed })
      }
      if (req.method === 'POST' && url.pathname === '/api/draft/git') {
        const body = await readJson(req)
        const mode = cleanGitMode(body.git)
        refuseReadOnlyUnderFlag(mode)
        refuseWhileOverridden('git')
        const currentGit = loadedNow().git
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
        // Saving replaces the pending policy only after the whole batch validates; the batch is
        // cleared only on success, so a refused save keeps it staged for review or discard.
        if (store !== undefined) store.replace(draftTopWith(options.projectRoot, store.get(), staged.rights, staged.git?.to ?? null))
        else saveDraftChanges(options.projectRoot, staged.rights, staged.git?.to ?? null, options.preset)
        draft = null
        return respondApply(res, { saved: true })
      }
      if (req.method === 'GET' && url.pathname === '/api/network') {
        // Read once: the callback is a snapshot, and calling it twice could mix two moments.
        const state = options.network?.() ?? null
        let pending: NetworkPolicy | null = null
        let problem: string | null = null
        try {
          // What the next start would use, flags and settings included, when the session can say; the policy alone otherwise.
          pending = state?.pending ?? loadedNow().network
        } catch (error) {
          problem = error instanceof Error ? error.message : String(error)
        }
        return send(res, 200, {
          applied: state?.applied ?? null,
          learning: state?.learning === true,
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
        // The pending policy gains the host first; applyLive then hands the addition to the
        // running proxy and records it in the session's durable permissions record, or reports
        // false and the host waits for the restart that applies the pending policy.
        let network: NetworkPolicy
        if (store !== undefined) {
          const result = networkAllowTop(store.get(), body.host, options.network?.()?.pending)
          store.replace(result.top)
          network = result.network
        } else {
          network = saveNetworkAllow(options.projectRoot, body.host, options.preset)
        }
        return send(res, 200, { ok: true, network, live: options.applyLive?.() ?? false })
      }
      if (req.method === 'POST' && url.pathname === '/api/network/remove') {
        const body = await readJson(req)
        if (options.network?.()?.learning === true) throw new RightsError('this is a learning run, which lets every host through, so there is no allowlist to remove from')
        let network: NetworkPolicy
        if (store !== undefined) {
          const result = networkRemoveTop(store.get(), body.host, options.network?.()?.pending)
          store.replace(result.top)
          network = result.network
        } else {
          network = saveNetworkRemove(options.projectRoot, body.host, options.preset)
        }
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
        let network: NetworkPolicy
        if (store !== undefined) {
          const result = networkAllowTop(store.get(), entry, options.network?.()?.pending)
          store.replace(result.top)
          network = result.network
        } else {
          network = saveNetworkAllow(options.projectRoot, entry, options.preset)
        }
        return send(res, 200, { ok: true, network, live: options.applyLive?.() ?? false })
      }
      if (req.method === 'POST' && url.pathname === '/api/network/mode') {
        const body = await readJson(req)
        // A mode change is never live: it lands in the pending policy and applies on restart.
        refuseWhileOverridden('network')
        let network: NetworkPolicy
        if (store !== undefined) {
          const result = networkModeTop(store.get(), body.mode, body.confirm)
          store.replace(result.top)
          network = result.network
        } else {
          network = saveNetworkMode(options.projectRoot, body.mode, body.confirm, options.preset)
        }
        return send(res, 200, { ok: true, network })
      }
      if (req.method === 'GET' && url.pathname === '/api/settings') {
        if (options.settings === undefined) return send(res, 404, { error: 'this session has no settings to show' })
        return send(res, 200, options.settings.view())
      }
      if (req.method === 'POST' && url.pathname === '/api/settings') {
        if (options.settings === undefined) return send(res, 404, { error: 'this session has no settings to change' })
        const body = await readJson(req)
        // Unknown names, values outside the registry's list and unconfirmed loosening are all refused here, before the shell is asked to change anything.
        const name = checkSettingName(body.name)
        let how: 'live' | 'restart'
        if (body.value === null) {
          how = options.settings.clear(name)
        } else {
          const value = parseSettingValue(name, body.value)
          const sentence = settingDef(name).loosens(value)
          if (sentence !== null && body.confirm !== sentence) throw new RightsError(`this choice was not confirmed. The confirmation text is: ${sentence}`)
          how = options.settings.set(name, value)
        }
        return send(res, 200, { ok: true, live: how === 'live', restarted: false, ...options.settings.view() })
      }
      if (req.method === 'POST' && url.pathname === '/api/delegation') {
        if (options.delegation === undefined) return send(res, 404, { error: 'this session does not hand tasks to helpers' })
        const body = await readJson(req)
        if (typeof body.id !== 'string' || typeof body.digest !== 'string') throw new RightsError('the answer must name the request it is for')
        // The digest names exactly what was shown, so an answer can never land on another request.
        if (!options.delegation.decide(body.id, body.digest, flag(body, 'allow'))) return send(res, 409, { error: 'that request is no longer waiting for an answer' })
        return send(res, 200, { ok: true })
      }
      // One helper only. Like taking them all away, it needs no confirmation.
      if (req.method === 'POST' && url.pathname === '/api/helper-stop') {
        const body = await readJson(req)
        if (typeof body.id !== 'string') throw new RightsError('the helper to stop must be named')
        // Not a request still waiting: that one is denied, where it is shown whole.
        const running = options.delegation?.helpers?.().some(helper => helper.id === body.id && helper.endedAt === null) === true
        if (!running || options.delegation?.stop?.(body.id) !== true) return send(res, 409, { error: 'that helper is not running any more' })
        return send(res, 200, { ok: true })
      }
      // Taking helpers away needs no restart and no confirmation: it only narrows, and may be urgent.
      if (req.method === 'POST' && url.pathname === '/api/helpers-off') {
        if (options.delegation?.revoke === undefined || (options.delegation.ceiling?.() ?? null) === null) return send(res, 409, { error: 'helpers are not on in this session' })
        await readJson(req)
        options.delegation.revoke()
        return send(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/api/apply') {
        await readJson(req)
        const problem = problemNow()
        if (problem !== null) return send(res, 409, { error: `the rules cannot be used, so the shell was not restarted: ${problem}` })
        return respondApply(res)
      }
      return send(res, 404, { error: 'not found' })
    } catch (error) {
      if (error instanceof RightsError || error instanceof PolicyFileError || error instanceof SettingsError) return send(res, 400, { error: error.message })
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

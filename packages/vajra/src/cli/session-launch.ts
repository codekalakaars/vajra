import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveAgents } from '../guard/agents.js'
import { loadProjectPolicy } from '../guard/project-policy.js'
import { ensureProjectCache, projectCacheDir } from '../session/caches.js'
import { auditGitStateAgainstPrevious, formatGitAudit, readGitAuditSnapshot, snapshotGitState, writeGitAuditSnapshot, type GitAuditSnapshot } from '../session/git-audit.js'
import { SHIM_DIR, writeNotice } from '../session/notice.js'
import { bubblewrapArgs } from '../view/launch.js'
import { planView, type ViewPlan } from '../view/plan.js'

/**
 * Everything the confined shell needs before it starts: the policy as a view, the command that applies
 * Landlock and seccomp inside it, and the bubblewrap command line that builds it. `shell.ts` uses this,
 * and so does the test harness that runs one command through the same stack as the real shell.
 */
export interface SessionLaunch {
  /** The bubblewrap program. */
  command: string
  /** Its arguments: the view, then the inner command. */
  args: string[]
  /** The environment for bubblewrap, including the notice launchers on PATH. */
  env: NodeJS.ProcessEnv
  /** What the view contains, which the notice names. */
  view: ViewPlan
  /** What the shell prints before it starts. Kept here so a test can launch without the messages. */
  messages: string[]
  /** Remove the notice directory. The shell calls it when the confined process has ended. */
  cleanup: () => void
  /** Host-side baseline used after the bubblewrap process exits. */
  gitAudit: GitAuditSnapshot | null
}

export function prepareLaunch(projectRoot: string, bwrapPath: string, resume: string[] | null): SessionLaunch {
  // A policy the view cannot express exactly is refused here, before anything starts.
  const policy = loadProjectPolicy(projectRoot)
  const view = planView(projectRoot, policy.config, policy.create, undefined, policy.git)

  const home = process.env.HOME ?? homedir()
  // The home directory is denied to the shell, so each project gets its own tool caches below it.
  // This directory is made on the host, then mounted and granted on its own; never a shared parent.
  const cacheDir = projectCacheDir(projectRoot, home)
  ensureProjectCache(cacheDir)
  const auditFile = join(cacheDir, 'git-audit.json')
  const previousAudit = readGitAuditSnapshot(auditFile)
  const hasGitMetadata = existsSync(join(projectRoot, '.git'))
  const gitAudit = hasGitMetadata ? snapshotGitState(projectRoot, [...view.protectedGit, ...view.gitConfigProtected]) : null
  const auditMessages = hasGitMetadata || previousAudit ? formatGitAudit(auditGitStateAgainstPrevious(projectRoot, previousAudit)) : []
  if (gitAudit) writeGitAuditSnapshot(auditFile, gitAudit)

  const inner = [process.execPath, join(dirname(fileURLToPath(import.meta.url)), 'shell-inner.js'), projectRoot, JSON.stringify(view.hidden), JSON.stringify(resume ?? []), cacheDir]
  // A shell gets every agent's profile, so the directories each keeps its login and history in are writable too.
  // Only those that exist, as in the guard: a path that is not there cannot be mounted.
  const binds = [cacheDir, ...resolveAgents([], undefined, true)
    .flatMap(profile => profile.write({ home, env: process.env }))
    .filter(path => existsSync(path))
    .map(path => realpathSync(path))]

  const messages = [`vajra: shell on ${projectRoot}\n`]
  if (!policy.fromFile) messages.push('vajra: no .vajra.json here, so the project is read-only. Add rules on the control page, or see docs/project-policy.md\n')
  if (view.hidden.length > 0) messages.push(`vajra: hidden: ${view.hidden.join(', ')}\n`)
  if (view.writable.length > 0) messages.push(`vajra: writable: ${view.writable.join(', ')}\n`)
  if (policy.git === 'commit') messages.push('vajra: git commit mode is on; git configuration changes and worktree/submodule setup commands are blocked by policy. Ask the developer to run them outside this shell.\n')
  if (view.gitScanDirectories > 0) messages.push(`vajra: protected git metadata in repositories found at startup (${view.gitScanDirectories} writable-folder directories scanned). Repositories created later need a shell restart to be protected.\n`)
  for (const path of view.gitConfigProtected) messages.push(`vajra: git config points at ${JSON.stringify(path)}, kept read-only\n`)
  messages.push(...view.gitWarnings)
  for (const path of view.writable.filter(path => ['node_modules', 'target'].includes(path.split('/').at(-1) ?? ''))) {
    messages.push(`vajra: warning: ${path}/ is writable. Changes there do not show in git diff, and run when you build or test.\n`)
  }
  if (view.creatable.length > 0) messages.push(`vajra: new files allowed in: ${view.creatable.join(', ')}\n`)
  messages.push(`vajra: tool caches for this project: ${cacheDir}\n`)
  messages.push(...auditMessages)
  if (resume) messages.push(`vajra: resuming ${resume[0]}\n`)
  messages.push('vajra: the network is not restricted. Type exit to leave.\n')

  // The notice to the agent, and the launchers that hand it over. Made for each session, so it names the rules this shell has.
  const shims = mkdtempSync(join(tmpdir(), 'vajra-shims-'))
  chmodSync(shims, 0o700)
  writeNotice(shims, { writable: view.writable, creatable: view.creatable, hidden: view.hidden, gitCommit: policy.git === 'commit', nestedGitScan: view.gitScanDirectories > 0 })

  return {
    command: bwrapPath,
    args: bubblewrapArgs({ projectRoot, view, command: inner, binds, readOnlyMounts: [{ source: shims, dest: SHIM_DIR }, ...(gitAudit ? [{ source: auditFile, dest: auditFile }] : [])] }),
    env: { ...process.env, VAJRA: '1', VAJRA_NOTICE_FILE: `${SHIM_DIR}/notice.md`, PATH: `${SHIM_DIR}:${process.env.PATH ?? ''}` },
    view,
    gitAudit,
    messages,
    cleanup: () => rmSync(shims, { recursive: true, force: true }),
  }
}

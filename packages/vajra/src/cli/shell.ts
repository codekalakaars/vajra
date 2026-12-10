import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { currentCapabilities, judgeEnforcement } from '../guard/enforcement.js'
import { loadProjectPolicy } from '../guard/project-policy.js'
import type { NetworkPolicy } from '../guard/network-policy.js'
import { NetworkSessionManager } from '../network/session.js'
import { policyText } from '../panel/rights.js'
import { startPanel } from '../panel/server.js'
import { agentOf, findAgent, findCommand, resumeCommand, type RunningAgent } from '../session/resume.js'
import { auditGitState, formatGitAudit } from '../session/git-audit.js'
import { probeBubblewrap, requireNetworkNamespace } from '../view/launch.js'
import { prepareLaunch } from './session-launch.js'

/**
 * Open a shell, or run one command, on the current project, confined three ways:
 *
 *  - bubblewrap decides what exists: `read: false` paths are not in the view and the
 *    project is read-only except where `.vajra.json` says otherwise;
 *  - Landlock, applied inside the view, decides what may be read, written, created and
 *    removed, and blocks everything outside the project and the system paths;
 *  - seccomp closes the calls that would get around the other two.
 *
 * None of these can change while the session runs. To change the rules, the control page edits
 * `.vajra.json` and asks for a restart: the session is stopped, started again from the new file,
 * and an agent that was running is started again with its own "continue" option. A command
 * started directly is started again the same way, or with its resume option when it is a known
 * agent.
 */

interface Ended {
  restart: boolean
  code: number
  /** For a shell restart: the agent command to start again in the new shell. */
  resume: string[] | null
  /** For a direct-run restart: the argv to start again. */
  command: string[] | null
  /** The `--agent` choice to keep for a direct run. */
  agent?: string
}

interface Session {
  pid: number
  /** The policy text this session was started from. */
  applied: string
  /** The validated network policy this session was started from, for the control page's applied list. */
  network: NetworkPolicy
  finished: Promise<Ended>
  requestRestart: () => Promise<void>
}

/** What one session starts: the person's shell, or one command. */
type SessionRequest =
  | { kind: 'shell'; resume: string[] | null; allowUnscrubbedGitConfig?: boolean }
  | { kind: 'command'; command: string[]; agent?: string; allowUnscrubbedGitConfig?: boolean }

const processGone = (pid: number): boolean => !existsSync(`/proc/${pid}`)

async function waitGone(pid: number, ms: number): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 100) {
    if (processGone(pid)) return true
    await delay(100)
  }
  return processGone(pid)
}

/** An agent killed mid-screen can leave the terminal in a full-screen or raw mode. */
function resetTerminal(): void {
  if (!process.stdout.isTTY) return
  process.stdout.write('\x1b[?1049l\x1b[?25h\x1b[?2004l\x1b[?1000l\x1b[?1006l\x1b[0m\r\n')
  // The shell that just ended was the terminal's foreground group, so this process is now in the background, and
  // changing the terminal from there stops it (the shell reports "Stopped") or fails with an I/O error. A program that
  // ignores SIGTTOU is allowed, and `stty` inherits that.
  spawnSync('sh', ['-c', "trap '' TTOU TTIN; exec stty sane"], { stdio: 'inherit' })
}

function startSession(projectRoot: string, bwrap: string, request: SessionRequest, network: NetworkSessionManager): Promise<Session> {
  const applied = policyText(projectRoot)
  const policy = loadProjectPolicy(projectRoot)
  return (async (): Promise<Session> => {
    try {
      // Fail closed before anything starts: a restricted policy without a working
      // namespace or proxy must refuse, never fall back to the shared network.
      if (policy.network.mode === 'restricted') {
        requireNetworkNamespace(bwrap)
        await network.restart({ allow: policy.network.effective, write: line => process.stderr.write(line) })
      } else {
        await network.close()
      }
      const launch = prepareLaunch(projectRoot, bwrap, request.kind === 'shell' ? request.resume : null, {
        ...(request.kind === 'command' ? { command: request.command } : {}),
        ...(request.kind === 'command' && request.agent !== undefined ? { agent: request.agent } : {}),
        ...(request.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}),
        ...(network.current === null ? {} : { network: network.current }),
      })
      for (const line of launch.messages) process.stderr.write(line)

      const child: ChildProcess = spawn(launch.command, launch.args, { stdio: 'inherit', env: launch.env })
      let restarting = false
      let agent: RunningAgent | null = null

      const finished = new Promise<Ended>((resolve, reject) => {
        const stop = async (): Promise<void> => {
          launch.cleanup()
          await network.close()
        }
        child.once('error', error => { void stop().then(() => reject(error)) })
        child.once('exit', (code, signal) => {
          void (async () => {
            await stop()
            const audit = launch.gitAudit ? auditGitState(projectRoot, launch.gitAudit) : []
            for (const line of formatGitAudit(audit)) process.stderr.write(line)
            const securityFailure = audit.some(finding => finding.kind === 'security-failure')
            const known = request.kind === 'command' ? agentOf(request.command) : null
            resolve({
              restart: restarting,
              code: securityFailure ? 125 : code ?? (signal ? 128 : 1),
              resume: request.kind === 'shell' && agent ? resumeCommand(agent.name) : null,
              command: request.kind === 'command' ? (known ? resumeCommand(known) : [...request.command]) : null,
              ...(request.kind === 'command' && known ? { agent: known } : request.kind === 'command' ? { agent: request.agent } : {}),
            })
          })()
        })
      })

      const requestRestart = async (): Promise<void> => {
        if (restarting || child.pid === undefined) return
        restarting = true
        agent = findAgent(child.pid)
        // The directly started command is the confined main process, not a descendant of a shell,
        // so when it is not a known agent its own argv is how it is found for a polite stop.
        const direct = request.kind === 'command' && agent === null ? findCommand(child.pid, request.command) : null
        const target = agent?.pid ?? direct
        // Ask the command first, so it can finish writing its session before everything is stopped.
        if (target !== null && target !== undefined && target !== child.pid) {
          process.kill(target, 'SIGTERM')
          await waitGone(target, 4000)
        }
        child.kill('SIGTERM')
        if (!(await waitGone(child.pid, 3000))) child.kill('SIGKILL')
      }

      return { pid: child.pid ?? 0, applied, network: policy.network, finished, requestRestart }
    } catch (error) {
      // A setup refusal leaves no helper behind, even when the failure was after the
      // proxy started but before the session did.
      await network.close()
      throw error
    }
  })()
}

/** Ask the desktop to open a page. False when there is no way to, so the address is printed instead. */
async function openBrowser(url: string): Promise<boolean> {
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.BROWSER) return false
  return new Promise<boolean>(resolve => {
    const opener = spawn('xdg-open', [url], { stdio: 'ignore', detached: true })
    const timer = setTimeout(() => resolve(true), 3000)
    opener.once('error', () => { clearTimeout(timer); resolve(false) })
    opener.once('exit', code => { clearTimeout(timer); resolve(code === 0) })
    opener.unref()
  })
}

/**
 * Run one session, restarting it from the new rules when the control page asks. The return value is
 * the confined process's exit code, which the caller propagates: a command that exits by itself ends
 * the loop, and a setup refusal is the caller's to map to its documented code.
 */
async function runSession(request: SessionRequest, browser: boolean | undefined): Promise<number> {
  const projectRoot = realpathSync(process.cwd())

  // First of all, before a proxy, a cache or a state directory exists: a kernel that enforces Landlock only
  // partly is a refusal unless the developer opted in by name, and then the weaker sandbox is announced.
  const enforcement = judgeEnforcement(currentCapabilities(), process.env)
  if (!enforcement.allowed) throw new Error(enforcement.message)
  if (enforcement.degraded) process.stderr.write(`vajra: warning: ${enforcement.message}\n`)

  // An unavailable view is a refusal, never a quieter shell: a shell that looks confined and is not is worse than none.
  const bubblewrap = probeBubblewrap()
  if (!bubblewrap.works || !bubblewrap.path) {
    throw new Error(`${bubblewrap.detail}\nVajra will not open a shell it cannot confine. Run \`vajra doctor --fix\`.`)
  }

  let current: Session | undefined
  const network = new NetworkSessionManager()
  // Whatever ends this process, the socket and private directory do not survive it.
  process.once('exit', () => network.closeSync())
  const panel = await startPanel({
    projectRoot,
    appliedPolicy: () => current?.applied ?? '',
    agent: () => (current ? findAgent(current.pid)?.name ?? null : null),
    onApply: () => { void current?.requestRestart() },
    // A snapshot: the page gets the running session's policy and denial log, never the
    // proxy or the session, so it has no way to control the socket or the allowlist.
    network: () => current === undefined
      ? null
      : { applied: current.network, denials: network.current?.denials ?? [] },
  })

  // The terminal sends Ctrl-C to the whole foreground group, so the confined process gets it itself.
  const ignoreInterrupt = () => {}
  // Never signal pid 0: that is this whole process group.
  const stop = (signal: NodeJS.Signals) => () => { if (current && current.pid > 0) process.kill(current.pid, signal) }
  const onTerminate = stop('SIGTERM')
  const onHangup = stop('SIGHUP')
  process.on('SIGINT', ignoreInterrupt)
  process.on('SIGTERM', onTerminate)
  process.on('SIGHUP', onHangup)

  try {
    const opened = browser !== false && await openBrowser(panel.browserUrl)
    process.stderr.write(opened
      ? 'vajra: control page opened in your browser\n'
      : `vajra: control page (open it in a browser): ${panel.browserUrl}\n`)

    let next: SessionRequest = request
    for (;;) {
      current = await startSession(projectRoot, bubblewrap.path, next, network)
      const ended = await current.finished
      if (!ended.restart) return ended.code
      resetTerminal()
      if (next.kind === 'shell') {
        process.stderr.write('vajra: rules changed, restarting the shell\n')
        next = { kind: 'shell', resume: ended.resume, ...(next.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}) }
      } else {
        const known = agentOf(ended.command ?? [])
        process.stderr.write(`vajra: rules changed, restarting ${known ? `agent ${known}` : 'the command'}\n`)
        next = { kind: 'command', command: ended.command ?? next.command, ...(ended.agent !== undefined ? { agent: ended.agent } : {}), ...(next.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}) }
      }
    }
  } finally {
    process.removeListener('SIGINT', ignoreInterrupt)
    process.removeListener('SIGTERM', onTerminate)
    process.removeListener('SIGHUP', onHangup)
    await network.close()
    await panel.close()
  }
}

/** `vajra`: the interactive shell, unchanged. A git-config scrub refusal is exit 125, like `vajra run`. */
export async function runProtectedShell(options: { browser?: boolean; allowUnscrubbedGitConfig?: boolean } = {}): Promise<void> {
  try {
    process.exitCode = await runSession({ kind: 'shell', resume: null, ...(options.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}) }, options.browser)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('--allow-unscrubbed-git-config')) {
      process.stderr.write(`vajra: ${message}\n`)
      process.exitCode = 125
      return
    }
    throw error
  }
}

/**
 * `vajra run` and the `vajra <agent>` sugar: one command confined to the project, with only the
 * state its own profile needs. The command's stdin, stdout, stderr and exit code are its own;
 * Vajra's messages go to stderr, and a setup refusal is 125 like the guard's.
 */
export async function runCommand(options: { browser?: boolean; command: string[]; agent?: string; allowUnscrubbedGitConfig?: boolean }): Promise<number> {
  try {
    return await runSession({ kind: 'command', command: options.command, ...(options.agent !== undefined ? { agent: options.agent } : {}), ...(options.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}) }, options.browser)
  } catch (error) {
    process.stderr.write(`vajra: ${error instanceof Error ? error.message : String(error)}\n`)
    return 125
  }
}

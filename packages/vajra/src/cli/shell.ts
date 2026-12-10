import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { loadProjectPolicy } from '../guard/project-policy.js'
import type { NetworkPolicy } from '../guard/network-policy.js'
import { NetworkSessionManager } from '../network/session.js'
import { policyText } from '../panel/rights.js'
import { startPanel } from '../panel/server.js'
import { findAgent, resumeCommand, type RunningAgent } from '../session/resume.js'
import { auditGitState, formatGitAudit } from '../session/git-audit.js'
import { probeBubblewrap, requireNetworkNamespace } from '../view/launch.js'
import { prepareLaunch } from './session-launch.js'

/**
 * Open a shell on the current project, confined three ways:
 *
 *  - bubblewrap decides what exists: `read: false` paths are not in the view and the
 *    project is read-only except where `.vajra.json` says otherwise;
 *  - Landlock, applied inside the view, decides what may be read, written, created and
 *    removed, and blocks everything outside the project and the system paths;
 *  - seccomp closes the calls that would get around the other two.
 *
 * None of these can change while the shell runs. To change the rules, the control page edits
 * `.vajra.json` and asks for a restart: the shell is stopped, started again from the new file,
 * and an agent that was running in it is started again with its own "continue" option.
 */

interface Ended {
  restart: boolean
  resume: string[] | null
  code: number
}

interface Session {
  pid: number
  /** The policy text this shell was started from. */
  applied: string
  /** The validated network policy this shell was started from, for the control page's applied list. */
  network: NetworkPolicy
  finished: Promise<Ended>
  requestRestart: () => Promise<void>
}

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

function startSession(projectRoot: string, bwrap: string, resume: string[] | null, network: NetworkSessionManager): Promise<Session> {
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
      const launch = prepareLaunch(projectRoot, bwrap, resume, network.current === null ? {} : { network: network.current })
      for (const line of launch.messages) process.stderr.write(line)

      const shell: ChildProcess = spawn(launch.command, launch.args, { stdio: 'inherit', env: launch.env })
      let restarting = false
      let agent: RunningAgent | null = null

      const finished = new Promise<Ended>((resolve, reject) => {
        const stop = async (): Promise<void> => {
          launch.cleanup()
          await network.close()
        }
        shell.once('error', error => { void stop().then(() => reject(error)) })
        shell.once('exit', (code, signal) => {
          void (async () => {
            await stop()
            const audit = launch.gitAudit ? auditGitState(projectRoot, launch.gitAudit) : []
            for (const line of formatGitAudit(audit)) process.stderr.write(line)
            const securityFailure = audit.some(finding => finding.kind === 'security-failure')
            resolve({ restart: restarting, resume: agent ? resumeCommand(agent.name) : null, code: securityFailure ? 125 : code ?? (signal ? 128 : 1) })
          })()
        })
      })

      const requestRestart = async (): Promise<void> => {
        if (restarting || shell.pid === undefined) return
        restarting = true
        agent = findAgent(shell.pid)
        // Ask the agent first, so it can finish writing its session before everything is stopped.
        if (agent) {
          process.kill(agent.pid, 'SIGTERM')
          await waitGone(agent.pid, 4000)
        }
        shell.kill('SIGTERM')
        if (!(await waitGone(shell.pid, 3000))) shell.kill('SIGKILL')
      }

      return { pid: shell.pid ?? 0, applied, network: policy.network, finished, requestRestart }
    } catch (error) {
      // A setup refusal leaves no helper behind, even when the failure was after the
      // proxy started but before the shell did.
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

export async function runProtectedShell(options: { browser?: boolean } = {}): Promise<void> {
  const projectRoot = realpathSync(process.cwd())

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
    // A snapshot: the page gets the running shell's policy and denial log, never the
    // proxy or the session, so it has no way to control the socket or the allowlist.
    network: () => current === undefined
      ? null
      : { applied: current.network, denials: network.current?.denials ?? [] },
  })

  // The terminal sends Ctrl-C to the whole foreground group, so the shell gets it itself.
  const ignoreInterrupt = () => {}
  // Never signal pid 0: that is this whole process group.
  const stop = (signal: NodeJS.Signals) => () => { if (current && current.pid > 0) process.kill(current.pid, signal) }
  process.on('SIGINT', ignoreInterrupt)
  process.on('SIGTERM', stop('SIGTERM'))
  process.on('SIGHUP', stop('SIGHUP'))

  try {
    const opened = options.browser !== false && await openBrowser(panel.browserUrl)
    process.stderr.write(opened
      ? 'vajra: control page opened in your browser\n'
      : `vajra: control page (open it in a browser): ${panel.browserUrl}\n`)

    let resume: string[] | null = null
    for (;;) {
      current = await startSession(projectRoot, bubblewrap.path, resume, network)
      const ended = await current.finished
      if (!ended.restart) {
        process.exitCode = ended.code
        return
      }
      resetTerminal()
      process.stderr.write('vajra: rules changed, restarting the shell\n')
      resume = ended.resume
    }
  } finally {
    process.removeListener('SIGINT', ignoreInterrupt)
    await network.close()
    await panel.close()
  }
}

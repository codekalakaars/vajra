import { spawn } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isVerifiedVajraPid } from '../cli/session-control.js'
import { openBrowser } from './browser.js'
import { dashboardBrowserUrl, preferredDashboardPort, readDashboardRecord, runningDashboard, type DashboardRecord } from './server.js'

// A session brings the dashboard up so there is one place that shows every session. It is a convenience: nothing here may stop or fail a confined session.

export const DASHBOARD_IDLE_EXIT_SECONDS = 600
const START_TIMEOUT_MS = 5000
const WATCH_INTERVAL_MS = 10_000

/** Only a person at a terminal gets a background server and a browser tab: a script, a CI job or a headless run asked for neither. */
export function autoDashboardWanted(input: { headless: boolean; stdinTty: boolean; stderrTty: boolean }, env: NodeJS.ProcessEnv = process.env): boolean {
  return !input.headless && input.stdinTty && input.stderrTty && env.VAJRA_DASHBOARD !== '0'
}

export interface Started {
  record: DashboardRecord
  /** True only for the process whose spawn won, so two sessions starting together warn once. */
  byUs: boolean
}

/** The running dashboard, or a new one in the background. `args` are passed on to the `vajra ui` it spawns. */
export async function startDashboard(args: readonly string[]): Promise<Started | null> {
  const running = await runningDashboard()
  if (running !== null) return { record: running, byUs: false }
  const cli = fileURLToPath(new URL('../cli/index.js', import.meta.url))
  // Detached into its own session and with no terminal, so Ctrl-C or a closed terminal ends this session and not the dashboard the other sessions are on.
  const child = spawn(process.execPath, [cli, 'ui', '--foreground', ...args], { cwd: homedir(), stdio: 'ignore', detached: true })
  let gone = false
  child.on('error', () => { gone = true })
  child.on('exit', () => { gone = true })
  child.unref()
  for (let waited = 0; waited < START_TIMEOUT_MS; waited += 100) {
    await delay(100)
    const record = readDashboardRecord()
    if (record !== null && isVerifiedVajraPid(record.pid, record.procStartTime)) return { record, byUs: record.pid === child.pid }
    // Checked after the record: a child that lost to another dashboard exits, and that one's record is the answer.
    if (gone) return null
  }
  return null
}

/** Whether a dashboard tab is already polling; if it cannot be said, no, so the person is not left without one. */
function viewerPresent(record: DashboardRecord): Promise<boolean> {
  return new Promise(resolve => {
    const req = httpRequest({ host: '127.0.0.1', port: record.port, path: '/api/viewers', headers: { Authorization: `Bearer ${record.token}` }, timeout: 2000 }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { if (text.length < 1024) text += chunk })
      res.on('end', () => {
        try {
          resolve((JSON.parse(text) as { recent?: unknown }).recent === true)
        } catch {
          resolve(false)
        }
      })
      res.on('error', () => resolve(false))
    })
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.on('error', () => resolve(false))
    req.end()
  })
}

export interface EnsureDashboardOptions {
  /** False under --no-browser: the dashboard still runs, nothing is opened. */
  browser: boolean
  /** True only for an explicit session `--open`: open a tab from this call even when one is already watching (exactly once — this function opens at most one tab). */
  explicitOpen?: boolean
  write?: (line: string) => void
}

/** Bring the dashboard up and put it in front of the person. The token address is never written: `vajra ui` prints it on demand. */
export async function ensureDashboard(options: EnsureDashboardOptions): Promise<void> {
  const write = options.write ?? ((line: string) => { process.stderr.write(line) })
  try {
    const started = await startDashboard(['--idle-exit', String(DASHBOARD_IDLE_EXIT_SECONDS)])
    if (started === null) {
      write('vajra: warning: the dashboard did not start; the session runs without it (run `vajra ui` to see why)\n')
      return
    }
    const { record, byUs } = started
    const wanted = preferredDashboardPort()
    if (byUs && record.port !== wanted) write(`vajra: warning: port ${wanted} is not available; the dashboard is on port ${record.port}\n`)
    if (!options.browser) return
    // A dashboard another session just started is being opened by that session; one already up is opened only when no tab is watching it — unless this call is an explicit `--open`, which asked for a tab of its own.
    // A tab that is already watching still deserves a line: saying nothing made a reused dashboard look like a failed start.
    if (options.explicitOpen !== true && !byUs && await viewerPresent(record)) {
      write('vajra: dashboard already open in a browser tab (vajra ui --open for another)\n')
      return
    }
    if (await openBrowser(dashboardBrowserUrl(record))) write('vajra: dashboard opened in your browser\n')
    else write('vajra: dashboard is running; run `vajra ui` for the address\n')
  } catch (error) {
    write(`vajra: warning: the dashboard did not start (${error instanceof Error ? error.message.replace(/[^\x20-\x7e]/g, '?') : 'unknown error'}); the session runs without it\n`)
  }
}

/**
 * Restart a dashboard that died while this session is running. A crash leaves its record behind; a deliberate stop
 * (`vajra ui --stop`, Ctrl-C) removes it, and that choice is left alone. Silent: the agent owns the screen by now.
 */
export function watchDashboard(options: { browser: boolean; intervalMs?: number }): () => void {
  let busy = false
  const timer = setInterval(() => {
    const record = readDashboardRecord()
    if (busy || record === null || isVerifiedVajraPid(record.pid, record.procStartTime)) return
    busy = true
    void ensureDashboard({ browser: options.browser, write: () => {} }).finally(() => { busy = false })
  }, options.intervalMs ?? WATCH_INTERVAL_MS)
  timer.unref()
  return () => clearInterval(timer)
}

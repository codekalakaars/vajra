import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const ptyHelper = join(import.meta.dirname, 'pty-run.py')

/** Whether the pty helper can run here: python3 with a working pty module. */
export function ptyAvailable() {
  try {
    accessSync(ptyHelper, constants.R_OK)
  } catch {
    return 'the pty helper is missing'
  }
  const probe = spawnSync('python3', ['-c', 'import pty,termios,fcntl; print("ok")'], { encoding: 'utf-8', timeout: 10_000 })
  if (probe.status !== 0) return `python3 pty module unavailable: ${(probe.stderr || probe.error?.message || '').trim()}`
  return false
}

/**
 * Start a command on a real pseudo-terminal through the Python helper.
 * The command is a session leader with a controlling terminal.
 *
 * `output()` is everything read from the pty so far (decoded lossily; use
 * `outputBytes()` when the exact bytes matter). Events from the helper
 * (termios reads, the exit status) arrive as promises, never lines mixed
 * into the terminal stream.
 */
export function spawnPty({ argv, cwd, env, cols = 80, rows = 24 }) {
  const proc = spawn('python3', [ptyHelper, String(cols), String(rows), '--', ...argv], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const chunks = []
  let bytes = 0
  proc.stdout.on('data', chunk => { chunks.push(chunk); bytes += chunk.length })
  const waiters = []
  let stderrBuf = ''
  let exitInfo = null
  let resolveExit
  const exitPromise = new Promise(resolve => { resolveExit = resolve })
  const readyPromise = new Promise((resolve, reject) => {
    waiters.push({ event: 'ready', resolve, reject })
    setTimeout(() => reject(new Error('pty helper did not become ready')), 15_000).unref?.()
  })
  proc.stderr.on('data', chunk => {
    stderrBuf += chunk
    let at
    while ((at = stderrBuf.indexOf('\n')) >= 0) {
      const line = stderrBuf.slice(0, at)
      stderrBuf = stderrBuf.slice(at + 1)
      if (!line.trim()) continue
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      if (ev.event === 'exit') {
        exitInfo = { code: ev.code, status: ev.status }
        resolveExit(exitInfo)
      }
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].event === ev.event) {
          const w = waiters.splice(i, 1)[0]
          w.resolve(ev)
        }
      }
    }
  })
  proc.once('exit', (code, signal) => {
    if (exitInfo === null) { exitInfo = { code, signal }; resolveExit(exitInfo) }
  })
  const send = cmd => proc.stdin.write(`${JSON.stringify(cmd)}\n`)
  const pty = {
    proc,
    pid: proc.pid,
    childPid: null,
    output: () => Buffer.concat(chunks).toString('utf-8'),
    outputBytes: () => Buffer.concat(chunks),
    byteLength: () => bytes,
    write: data => send(typeof data === 'string' ? { cmd: 'write', text: data } : { cmd: 'write', hex: data.toString('hex') }),
    writeHex: hex => send({ cmd: 'write', hex }),
    resize: (r, c) => send({ cmd: 'resize', rows: r, cols: c }),
    signal: (sig, target = 'leader') => send({ cmd: 'signal', signal: sig, target }),
    hup: () => send({ cmd: 'hup' }),
    termios: () => new Promise((resolve, reject) => {
      const waiter = { event: 'termios', resolve, reject }
      waiters.push(waiter)
      setTimeout(() => {
        const at = waiters.indexOf(waiter)
        if (at >= 0) waiters.splice(at, 1)
        reject(new Error('termios query timed out'))
      }, 10_000).unref?.()
      send({ cmd: 'termios' })
    }),
    waitExit: (ms = 30_000) => Promise.race([
      exitPromise,
      delay(ms).then(() => { throw new Error(`timed out waiting for the pty command to exit\n--- output ---\n${pty.output()}`) }),
    ]),
    exited: () => exitInfo,
    /** Poll `predicate(pty)` until it is truthy, or fail naming what was waited for. */
    async waitFor(predicate, what, ms = 30_000) {
      const deadline = Date.now() + ms
      for (;;) {
        let value
        try { value = await predicate() } catch { value = null }
        if (value) return value
        if (Date.now() >= deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}\n--- output (tail) ---\n${pty.output().slice(-4000)}`)
        await delay(50)
      }
    },
    textSince: mark => pty.output().slice(mark),
    mark: () => pty.output().length,
    kill: () => { try { send({ cmd: 'shutdown' }) } catch { /* gone */ } try { proc.kill('SIGKILL') } catch { /* gone */ } },
  }
  readyPromise.then(ev => { pty.childPid = ev.pid }).catch(() => {})
  pty.ready = readyPromise
  return pty
}

import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync, lstatSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { removeTree } from './remove-tree.mjs'

export const dist = join(import.meta.dirname, '..', '..', 'dist')
export const cli = join(dist, 'cli', 'index.js')
const { listSessions } = await import(pathToFileURL(join(dist, 'activity', 'log.js')).href)

export function fixture(t, { prefix = 'vajra-life-' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const dirs = { project: join(root, 'project'), home: join(root, 'home'), bin: join(root, 'bin'), temp: join(root, 'tmp'), run: join(root, 'run'), state: join(root, 'home', '.local', 'state') }
  for (const dir of [...Object.values(dirs), join(dirs.project, 'out')]) mkdirSync(dir, { recursive: true })
  // The runtime directory must be private, or the egress socket goes to the shared temp directory instead.
  chmodSync(dirs.run, 0o700)
  writeFileSync(join(dirs.project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true, delete: true } } }))
  const env = {
    ...process.env,
    HOME: dirs.home,
    TMPDIR: dirs.temp,
    SHELL: '/bin/bash',
    PATH: `${dirs.bin}:${process.env.PATH ?? ''}`,
    XDG_RUNTIME_DIR: dirs.run,
    XDG_STATE_HOME: dirs.state,
    XDG_DATA_HOME: join(dirs.home, '.local', 'share'),
    XDG_CACHE_HOME: join(dirs.home, '.cache'),
    XDG_CONFIG_HOME: join(dirs.home, '.config'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  }
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'VAJRA_HEADLESS', 'VAJRA_PRESET']) delete env[name]
  const fx = { root, ...dirs, env }
  // One cleanup hook, and it stops the fixture's processes before removing anything: snapshotted processes are matched by pid and start time (a recycled pid is never signalled), then removal retries while dying processes still hold files.
  t.after(async () => {
    const errors = []
    try {
      const targets = related(root)
      for (const proc of targets) { try { process.kill(proc.pid, 'SIGKILL') } catch {} }
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && stillAlive(targets).length > 0) await delay(25)
      const survivors = stillAlive(targets)
      if (survivors.length > 0) {
        errors.push(`still alive after SIGKILL: ${survivors.map(p => `${p.pid} ${p.cmd}`).join('; ')}`)
      }
    } catch (e) {
      errors.push(`killing fixture processes: ${e instanceof Error ? e.message : String(e)}`)
    }
    try {
      await removeTree(root)
    } catch (e) {
      errors.push(`removing ${root}: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (errors.length > 0) throw new Error(`fixture cleanup failed: ${errors.join('; ')}`)
  })
  return fx
}

export function fake(fx, name, body) {
  const file = join(fx.bin, name)
  writeFileSync(file, body)
  chmodSync(file, 0o755)
  return file
}

export const FAKE_AGENT = `#!/bin/sh
mode="$1"
echo $$ > out/agent.pid
sleep 1000.11 &
echo $! > out/child.pid
( sleep 1000.22 & echo $! > out/grandchild.pid; wait ) &
# A child that left the agent's process group, the way a daemon does.
if command -v setsid >/dev/null 2>&1; then setsid sleep 1000.33 >/dev/null 2>&1 & fi
echo ready > out/ready
case "$mode" in
  fork-exit) sleep 2; exit 0 ;;
  stdin) cat >/dev/null; exit 0 ;;
  *) while :; do sleep 1; done ;;
esac
`

export async function until(predicate, what, ms = 15_000, context = () => '') {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}\n${context()}`)
    await delay(50)
  }
}

function readProc(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (rest[0] === 'Z' || rest[0] === 'X') return null
    return { pid: Number(pid), ppid: Number(rest[1]), start: rest[19], state: rest[0] }
  } catch { return null }
}

function allPids() {
  return readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number)
}

function text(path) {
  try { return readFileSync(path, 'utf8').split('\0').join(' ') } catch { return '' }
}

export function related(needle) {
  const found = []
  for (const pid of allPids()) {
    if (pid === process.pid) continue
    const proc = readProc(pid)
    if (proc === null) continue
    const cmd = text(`/proc/${pid}/cmdline`)
    if (cmd.includes(needle) || text(`/proc/${pid}/environ`).includes(needle)) found.push({ ...proc, cmd: cmd.slice(0, 600) })
  }
  return found
}

export function descendants(rootPid) {
  const children = new Map()
  for (const pid of allPids()) {
    const proc = readProc(pid)
    if (proc === null) continue
    if (!children.has(proc.ppid)) children.set(proc.ppid, [])
    children.get(proc.ppid).push(proc)
  }
  const found = []
  const queue = [rootPid]
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()) ?? []) { found.push({ ...child, cmd: text(`/proc/${child.pid}/cmdline`).slice(0, 600) }); queue.push(child.pid) }
  }
  return found
}

export function stillAlive(snapshot) {
  return snapshot.filter(entry => readProc(entry.pid)?.start === entry.start)
}

export function leftoverPaths(fx) {
  const names = /^(vajra-(net|shims|home|guard)-|view-tmp-|inbound$|egress\.sock$|in-\d+\.sock$)/
  const found = []
  const walk = (dir, depth) => {
    if (depth > 8) return
    let entries
    try { entries = readdirSync(dir) } catch { return }
    for (const name of entries) {
      const path = join(dir, name)
      if (names.test(name)) { found.push(path); continue }
      if (path === fx.project || path === fx.state) continue
      let info
      try { info = lstatSync(path) } catch { continue }
      if (info.isDirectory() && !info.isSymbolicLink()) walk(path, depth + 1)
    }
  }
  walk(fx.root, 0)
  return found
}

export function accepts(port) {
  return new Promise(resolve => {
    const socket = connect({ port, host: '127.0.0.1' })
    const done = ok => { socket.destroy(); resolve(ok) }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(2000, () => done(false))
  })
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

export function sessions(fx) {
  return listSessions(join(fx.state, 'vajra', 'activity'))
}

export async function startRun(fx, { mode = 'loop', publish, loopback, extra = [], env = {}, stdio = ['pipe', 'pipe', 'pipe'], viaParent = false } = {}) {
  if (!existsSync(join(fx.bin, 'lifeagent'))) fake(fx, 'lifeagent', FAKE_AGENT)
  const args = [cli, 'run', '--headless', '--project', fx.project, '--policy', join(fx.project, '.vajra.json'), '--agent', 'none', '--network', 'restricted',
    ...(publish === undefined ? [] : ['--publish', String(publish)]),
    ...(loopback === undefined ? [] : ['--allow-loopback', String(loopback)]),
    ...extra, '--', 'lifeagent', mode]
  const run = { output: '', exited: null, parent: null }
  let child
  if (viaParent) {
    const script = `const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ${JSON.stringify(args)}, { cwd: ${JSON.stringify(fx.project)}, stdio: ['pipe', 'ignore', 'ignore'] }); console.log(c.pid); setInterval(() => {}, 1000)`
    run.parent = spawn(process.execPath, ['-e', script], { env: { ...fx.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    run.parent.stderr.on('data', chunk => { run.output += chunk })
    const pid = await new Promise((resolve, reject) => {
      run.parent.stdout.once('data', chunk => resolve(Number(String(chunk).trim())))
      run.parent.once('error', reject)
    })
    child = { pid, kill: signal => process.kill(pid, signal) }
    run.exit = new Promise(resolve => { const watch = setInterval(() => { try { process.kill(pid, 0) } catch { clearInterval(watch); resolve(null) } }, 50) })
  } else {
    child = spawn(process.execPath, args, { cwd: fx.project, env: { ...fx.env, ...env }, stdio })
    child.stdout?.on('data', chunk => { run.output += chunk })
    child.stderr?.on('data', chunk => { run.output += chunk })
    run.exit = new Promise(resolve => child.once('exit', (code, signal) => { run.exited = { code, signal }; resolve(run.exited) }))
  }
  run.child = child
  run.pid = child.pid
  await until(() => existsSync(join(fx.project, 'out', 'ready')), 'the fake agent to be ready', 30_000, () => `vajra ${run.pid} output:\n${run.output}`)
  run.tree = descendants(child.pid)
  run.related = related(fx.root)
  return run
}

export async function expectGone(fx, run, { within = 10_000, what = 'the session' } = {}) {
  const started = Date.now()
  const survivors = () => {
    const alive = new Map()
    for (const entry of [...stillAlive(run.tree), ...related(fx.root)]) alive.set(entry.pid, entry)
    return [...alive.values()]
  }
  await until(() => survivors().length === 0, `${what} to leave nothing running`, within, () => `still alive:\n${survivors().map(p => `  ${p.pid} ppid ${p.ppid} ${p.cmd}`).join('\n')}\nvajra output:\n${run.output}`)
  return Date.now() - started
}

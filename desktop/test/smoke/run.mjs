// Runs the end-to-end checks with no display, then kills the app outright while a session runs.
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const electron = createRequire(import.meta.url)('electron')
const main = fileURLToPath(new URL('main.mjs', import.meta.url))
const day = fileURLToPath(new URL('project.mjs', import.meta.url))
const roots = []

function start(extra, stdio, script = main) {
  const root = mkdtempSync(join(tmpdir(), 'vd-'))
  roots.push(root)
  // With a display to reach, the run would open windows on it and write over the person's clipboard.
  const env = { ...process.env, VAJRA_SMOKE_ROOT: root, ...extra }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  // A terminal opened by an Electron app sets this, which would run Electron as Node instead.
  delete env.ELECTRON_RUN_AS_NODE
  return spawn(electron, ['--ozone-platform=headless', script], { env, stdio })
}

async function checks(script) {
  const app = start({}, ['ignore', 'inherit', 'inherit'], script)
  return new Promise(done => app.on('exit', code => done(code === 0)))
}

async function killed() {
  const app = start({ VAJRA_SMOKE_HOLD: '1' }, ['ignore', 'pipe', 'ignore'])
  let output = ''
  const held = await new Promise((done, fail) => {
    const late = setTimeout(() => fail(new Error('the app never started a session')), 90_000)
    app.stdout.on('data', data => {
      output += data
      const found = /^holding (.*)$/m.exec(output)
      if (found) { clearTimeout(late); done(JSON.parse(found[1])) }
    })
  })
  const sandbox = () => readdirSync('/proc').filter(name => /^\d+$/.test(name)).filter(pid => {
    try { return readFileSync(`/proc/${pid}/cmdline`, 'utf-8').includes(held.project) } catch { return false }
  })
  const alive = () => { try { process.kill(held.pid, 0); return true } catch { return false } }
  const before = sandbox().length
  app.kill('SIGKILL')
  let left = true
  for (let waited = 0; left && waited < 20_000; waited += 250) {
    await new Promise(done => setTimeout(done, 250))
    left = alive() || sandbox().length > 0
  }
  const passed = before > 0 && !left
  process.stdout.write(`${passed ? 'ok  ' : 'FAIL'} killing the app leaves no session behind${passed ? '' : `  [before ${before}, vajra alive ${alive()}, left ${sandbox().join()}]`}\n`)
  // A killed app cannot stop its dashboard, which closes itself after ten idle minutes; stop this run's now.
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    try {
      const env = readFileSync(`/proc/${pid}/environ`, 'utf-8').split('\0')
      if (env.includes(`XDG_STATE_HOME=${join(held.root, 'state')}`) && readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0').includes('ui')) process.kill(Number(pid), 'SIGTERM')
    } catch {}
  }
  return passed
}

let passed = false
try {
  // One of them alone: VAJRA_SMOKE_ONLY=project.
  passed = process.env.VAJRA_SMOKE_ONLY === 'project' ? await checks(day) : [await checks(main), await checks(day), await killed()].every(Boolean)
} finally {
  // What is left of a killed app may still be writing.
  await new Promise(done => setTimeout(done, 1000))
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
process.exit(passed ? 0 : 1)

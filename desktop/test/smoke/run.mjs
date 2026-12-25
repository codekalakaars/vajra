// Runs the end-to-end checks with no display, then kills the app outright while a session runs.
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const electron = createRequire(import.meta.url)('electron')
const main = fileURLToPath(new URL('main.mjs', import.meta.url))
const roots = []

function start(extra, stdio) {
  const root = mkdtempSync(join(tmpdir(), 'vd-'))
  roots.push(root)
  // With a display to reach, the run would open windows on it and write over the person's clipboard.
  const env = { ...process.env, VAJRA_SMOKE_ROOT: root, ...extra }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  return spawn(electron, ['--ozone-platform=headless', main], { env, stdio })
}

async function checks() {
  const app = start({}, ['ignore', 'inherit', 'inherit'])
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
  // The dashboard outlives the app by design; stop the one belonging to this run's folder.
  try {
    execFileSync(process.env.VAJRA_DESKTOP_VAJRA ?? 'vajra', ['ui', '--stop'], { env: { ...process.env, XDG_STATE_HOME: join(held.root, 'state') }, stdio: 'ignore' })
  } catch {}
  return passed
}

let passed = false
try {
  passed = [await checks(), await killed()].every(Boolean)
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}
process.exit(passed ? 0 : 1)

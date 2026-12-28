// A developer's first day with the app, on a small web project: add it, set it up, and work in it. Every step
// is a click or a key press in the real window, and the sandbox is the real one. No agent and no login is used.
import { app } from 'electron'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepare, startApp } from '../../dist/main/app.js'
import { findExecutable, findUsable } from '../../dist/main/vajra.js'

const root = process.env.VAJRA_SMOKE_ROOT
if (process.env.DISPLAY !== undefined || process.env.WAYLAND_DISPLAY !== undefined) {
  process.stdout.write('refusing to run with a display: use "npm run smoke"\n')
  app.exit(2)
  throw new Error('a display is set')
}
app.setPath('userData', join(root, 'data'))
prepare()

const project = join(root, 'shop')
const files = {
  'package.json': JSON.stringify({ name: 'shop', version: '1.0.0', type: 'module', scripts: { test: 'node --test', start: 'node src/server.js' } }, null, 2),
  'README.md': '# Shop\n',
  '.gitignore': 'node_modules/\n.env\n',
  '.env': 'STRIPE_KEY=top-secret\n',
  'src/price.js': 'export const total = (price, count) => price + count\n',
  'src/server.js': "import { createServer } from 'node:http'\ncreateServer((_q, r) => r.end('shop is open')).listen(Number(process.env.PORT ?? 3000), '127.0.0.1')\n",
  'test/price.test.js': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { total } from '../src/price.js'\ntest('total', () => assert.equal(total(3, 4), 12))\n",
  'docs/plan.md': 'plan\n',
  'api/.env': 'DB_PASSWORD=also-secret\n',
  'api/index.js': 'export {}\n',
  'api/lib/db.js': 'export {}\n',
}
for (const [name, text] of Object.entries(files)) {
  mkdirSync(dirname(join(project, name)), { recursive: true })
  writeFileSync(join(project, name), text)
}
const git = (...args) => execFileSync('git', args, { cwd: project, encoding: 'utf-8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'dev', GIT_AUTHOR_EMAIL: 'dev@example.invalid', GIT_COMMITTER_NAME: 'dev', GIT_COMMITTER_EMAIL: 'dev@example.invalid' } })
git('init', '-q', '-b', 'main')
git('config', 'user.name', 'dev')
git('config', 'user.email', 'dev@example.invalid')
git('add', '.')
git('commit', '-qm', 'first')

// A home of its own, so no login or setting of the person running this is read.
const env = { ...process.env, HOME: root, VAJRA_DESKTOP_VAJRA: process.env.VAJRA_DESKTOP_VAJRA ?? findExecutable('vajra', process.env.PATH), XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), SHELL: '/bin/bash' }
for (const name of ['state', 'config', 'config/vajra', 'data']) mkdirSync(join(root, name), { recursive: true, mode: 0o700 })

const results = []
const check = (name, passed, detail = '') => {
  results.push(passed)
  process.stdout.write(`${passed ? 'ok  ' : 'FAIL'} project ${Math.round(process.uptime())}s: ${name}${passed || detail === '' ? '' : `  [${detail}]`}\n`)
}
const sleep = ms => new Promise(done => setTimeout(done, ms))
async function until(read, wanted, ms = 20_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await Promise.resolve().then(read).catch(() => undefined)
    if (value !== undefined && wanted(value)) return value
    if (Date.now() > end) return value
    await sleep(150)
  }
}

async function main() {
  const { programs, problem } = await findUsable(env)
  if (programs === null) throw new Error(problem)
  const messages = []
  const asked = []
  let answer = true
  let folder = project
  const running = await startApp({
    programs, problem, env, appRoot: fileURLToPath(new URL('../..', import.meta.url)), show: true, pollMs: 700,
    dataDir: join(root, 'data', 'vajra'), find: () => findUsable(env), latest: async () => null,
    chooseFolder: async () => folder,
    confirm: async (_window, message) => { asked.push(message); return answer },
    tell: (_window, message) => { messages.push(message) },
    notify: () => {},
  })
  const page = running.bar.webContents
  const run = (contents, code) => contents.executeJavaScript(code, true)
  const click = id => run(page, `document.getElementById(${JSON.stringify(id)}).click()`)
  const home = () => run(page, 'document.getElementById("home").innerText')
  const pick = (id, value) => run(page, `(() => { const one = document.getElementById(${JSON.stringify(id)}); one.value = ${JSON.stringify(value)}; one.dispatchEvent(new Event('change')) })()`)
  const value = id => run(page, `document.getElementById(${JSON.stringify(id)}).value`)
  // Without a display the window starts with no size, and pictures of it are empty.
  running.window.setContentSize(1400, 1000)
  const shot = async name => { if (process.env.VAJRA_SMOKE_SHOTS) { await sleep(400); writeFileSync(join(process.env.VAJRA_SMOKE_SHOTS, `${name}.png`), (await page.capturePage()).toPNG()) } }

  /** A terminal opened with the buttons, once its prompt is there. */
  async function open(button) {
    const before = new Set(running.terminals.keys())
    await click(button)
    const key = await until(() => [...running.terminals.keys()].find(one => !before.has(one)), one => one !== undefined)
    const contents = running.terminals.get(key).view.webContents
    const screen = () => run(contents, 'window.vajraScreen()')
    await until(screen, text => /[$#>] ?$/m.test(text))
    let count = 0
    return {
      key,
      contents,
      screen,
      /** Types a command and gives what it printed and its exit code. */
      async do(command, ms = 20_000) {
        count += 1
        const mark = `ended${count}`
        contents.focus()
        for (const char of `clear; ${command}; printf '\\n%s=%s\\n' ${mark} $?\r`) {
          const keyCode = char === '\r' ? 'Enter' : char
          const modifiers = /[A-Z]/.test(char) ? ['shift'] : []
          contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
          contents.sendInputEvent({ type: 'char', keyCode: char, modifiers })
          contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
        }
        const text = await until(screen, one => new RegExp(`^${mark}=\\d+`, 'm').test(one), ms) ?? ''
        return { text, code: Number(new RegExp(`^${mark}=(\\d+)`, 'm').exec(text)?.[1] ?? -1) }
      },
    }
  }

  try {
    // Adding it.
    await until(home, text => /Open a project/.test(text))
    check('there are no start buttons in the bar', await run(page, 'document.querySelectorAll("header [data-agent], #new").length') === 0)
    await click('open-project')
    const setup = await until(home, text => /Set up shop/.test(text) && /Network/.test(text))
    check('a new project opens on its setup page', /Set up shop/.test(setup) && /What agents may change/.test(setup) && /Settings for this project/.test(setup), setup.slice(0, 300))
    check('its folders are listed, and a secret file is hidden without asking', /src\//.test(setup) && /docs\//.test(setup) && !/\.git\//.test(setup), setup.slice(0, 600))
    await shot('setup-new')

    // Setting it up.
    await pick('access-src/', 'edit')
    await pick('access-test/', 'edit')
    await pick('access-docs/', 'hidden')
    folder = join(root, 'data')
    await click('deeper')
    check('a folder outside the project cannot be allowed', await until(() => messages.join(), text => /inside this project/.test(text), 5000) !== undefined && running.state().setup.edit.length === 2, messages.join())
    const web = 20_000 + process.pid % 10_000
    const database = createServer((_q, r) => r.end('database says hi'))
    await new Promise(done => database.listen(0, '127.0.0.1', done))
    await pick('ports-publish', 'abc')
    await until(() => messages.join(), text => /Ports are numbers/.test(text), 5000)
    check('a port that is not one is refused', /Ports are numbers/.test(messages.join()) && running.state().setup.publish.length === 0)
    await pick('ports-publish', String(web))
    await pick('ports-reach', String(database.address().port))
    answer = false
    await pick('project-network', 'open')
    await until(() => asked.length, count => count > 0)
    await sleep(600)
    check('loosening the network asks first, and a no keeps it', /In shop: .*whole network/.test(asked.join()) && await value('project-network') === '')
    answer = true
    await pick('project-tracing', 'full')
    check('a project setting is saved by Vajra itself', await until(() => value('project-tracing'), one => one === 'full') === 'full' && /"project": "full"/.test(execFileSync(programs.vajra, ['settings', 'list', '--json', '--project', project], { env: { ...env, PATH: `${dirname(programs.node)}:${env.PATH}` }, cwd: project, encoding: 'utf-8' })))
    await shot('setup-done')
    await click('setup-done')
    const ready = await until(home, text => /History/.test(text))
    check('its page says what agents may do', /Agents may edit src\/, test\//.test(ready) && /Let the next session commit to Git/.test(ready), ready)
    await shot('project-page')

    // Working in it, in a shell: what an agent there could do.
    const one = await open('home-start-shell')
    const seen = await one.do('ls -a')
    check('hidden files and folders are not there', !/\.env/.test(seen.text) && !/docs/.test(seen.text) && /src/.test(seen.text), seen.text)
    const failing = await one.do('npm test')
    check('the project\'s own tests run', /fail 1/.test(failing.text) && failing.code !== 0, failing.text)
    await one.do(`printf 'export const total = (price, count) => price * count\\n' > src/price.js`)
    const passing = await one.do('npm test')
    check('a fix in an allowed folder makes them pass, and is in the real project', passing.code === 0 && /price \* count/.test(readFileSync(join(project, 'src/price.js'), 'utf-8')), passing.text)
    const refused = await one.do('printf x >> README.md')
    check('a file that was not allowed cannot be changed', refused.code !== 0 && /[Rr]ead-only|denied/.test(refused.text) && readFileSync(join(project, 'README.md'), 'utf-8') === '# Shop\n', refused.text)
    const wiped = await one.do('rm -rf api package.json')
    check('nor deleted', wiped.code !== 0 && existsSync(join(project, 'api/index.js')) && existsSync(join(project, 'package.json')), wiped.text)
    const nested = await one.do('cat api/.env')
    check('a secret file further inside is hidden too', !/also-secret/.test(nested.text), nested.text)
    const commit = await one.do('git add -A && git commit -qm fix')
    check('it cannot commit unless allowed', commit.code !== 0 && git('log', '--oneline').trim().split('\n').length === 1, commit.text)
    const publish = await one.do('npm publish')
    check('publishing a package is blocked', publish.code !== 0 && /vajra/i.test(publish.text), publish.text)
    const outside = await one.do('curl -sS --max-time 8 https://example.com')
    check('the network reaches nothing that was not allowed', outside.code !== 0, outside.text)
    const local = await one.do(`curl -sS --max-time 5 http://127.0.0.1:${database.address().port}`)
    check('a server on this machine can be used once allowed', /database says hi/.test(local.text), local.text)
    await one.do(`(PORT=${web} npm start > /dev/null 2>&1 &) ; sleep 2`)
    const answered = await until(() => fetch(`http://127.0.0.1:${web}`).then(r => r.text()), text => /shop is open/.test(text), 10_000)
    check('a server started in the session opens on this machine', answered === 'shop is open', String(answered))

    // The dashboard beside it.
    const dashboard = running.dashboard.webContents
    const shown = () => run(dashboard, 'document.getElementById("detail").innerText')
    const beside = await until(shown, text => /What the agent can do/.test(text))
    check('the dashboard beside it shows this session', /shop/.test(beside) && /1 host refused/.test(beside), beside.slice(0, 500))
    const given = await until(shown, text => /This session/.test(text), 10_000)
    check('and what the setup allowed in it', /Edit and delete: src\/, test\//.test(given ?? '') && /Hidden: docs\//.test(given ?? ''), String(given).slice(0, 700))
    const tab = name => run(dashboard, `[...document.querySelectorAll('#tabs button')].find(one => one.textContent.startsWith(${JSON.stringify(name)})).click()`)
    await tab('Network')
    const offered = await until(() => run(dashboard, `[...document.querySelectorAll('#detail button')].map(one => one.textContent).join('|')`), text => /Allow/.test(text), 10_000)
    check('a refused host can be allowed there', /Allow/.test(offered ?? ''), offered)
    if (process.env.VAJRA_SMOKE_SHOTS) { await sleep(400); writeFileSync(join(process.env.VAJRA_SMOKE_SHOTS, 'project-network.png'), (await dashboard.capturePage()).toPNG()) }
    await tab('Files')
    const tree = await until(shown, text => /src/.test(text) && /README/.test(text), 10_000)
    check('its files tab shows the rights chosen in setup', /src/.test(tree ?? ''), String(tree).slice(0, 400))

    // Letting one session commit.
    await run(page, `window.vajraBar.project(${JSON.stringify(project)}, true)`)
    await until(home, text => /History/.test(text))
    await click('commit')
    await click('home-start-shell')
    const why = await until(() => run([...running.terminals.values()].at(-1).view.webContents, 'window.vajraScreen()'), text => /session ended with code 125/.test(text))
    check('it does not start while a file Git tracks is hidden, and says why', /docs" is hidden: Git tracks it/.test(why.replace(/\n/g, '')), why)
    await running.closeSession([...running.terminals.keys()].at(-1), false)
    await run(page, `window.vajraBar.project(${JSON.stringify(project)}, true)`)
    await until(home, text => /History/.test(text))
    await click('configure')
    await until(home, text => /Set up shop/.test(text) && /Network/.test(text))
    await pick('access-docs/', 'read')
    await click('setup-done')
    await until(home, text => /History/.test(text))
    await click('commit')
    const two = await open('home-start-shell')
    const done = await two.do('git add src && git commit -qm "Fix the total" && git log --oneline | head -1')
    check('a second session starts beside the first, which keeps the port', running.terminals.get(two.key).exited === null && !messages.join().includes('uses port'), messages.join())
    check('with the box ticked, that session can commit', done.code === 0 && /Fix the total/.test(git('log', '-1', '--format=%s')), done.text)
    const hook = await two.do(`printf 'x' > .git/hooks/pre-commit`)
    check('but not plant a Git hook', hook.code !== 0 && !existsSync(join(project, '.git/hooks/pre-commit')), hook.text)
    await run(page, `window.vajraBar.project(${JSON.stringify(project)}, true)`)
    await until(home, text => /History/.test(text))
    check('the box is not ticked the next time', await run(page, 'document.getElementById("commit").checked') === false)
    check('both sessions are listed as running', running.state().projects[0].running === 2, String(running.state().projects[0].running))

    // Changing the setup counts for the next session, and what goes missing does not stop it.
    await click('configure')
    await until(home, text => /Set up shop/.test(text) && /Network/.test(text))
    check('the setup page keeps what was chosen', await value('access-src/') === 'edit' && await value('access-docs/') === 'read' && await value('ports-publish') === String(web))
    await click('allow-none')
    folder = join(project, 'api')
    await click('deeper')
    await until(() => running.state().setup.edit.join(), text => text === 'api/', 5000)
    check('everything can be taken back, and one folder allowed by picking it', running.state().setup.edit.join() === 'api/')
    await click('setup-done')
    for (const { key } of [one, two]) await running.closeSession(key, false)
    const three = await open('home-start-shell')
    const wrote = await three.do('printf "// y\\n" >> api/index.js && printf y > api/lib/new.js && ! printf z >> src/price.js')
    check('the next session follows the new choice, also in a folder that holds a secret', wrote.code === 0 && existsSync(join(project, 'api/lib/new.js')) && /y/.test(readFileSync(join(project, 'api/index.js'), 'utf-8')) && !/z/.test(readFileSync(join(project, 'src/price.js'), 'utf-8')), wrote.text)
    check('the secret inside it stays hidden', !/also-secret/.test((await three.do('cat api/.env')).text))
    await running.closeSession(three.key, false)
    renameSync(join(project, 'api'), join(project, 'server'))
    const four = await open('home-start-shell')
    check('a folder that was renamed does not stop a session', (await four.do('pwd')).code === 0)
    await running.closeSession(four.key, false)
    await run(page, `window.vajraBar.project(${JSON.stringify(project)}, true)`)
    const history = await until(async () => { await running.poll(); return running.state().projects[0] }, one => one.sessions.length === 4 && one.running === 0)
    check('the history has every session', history.sessions.length === 4 && history.sessions.every(one => one.state === 'ended'), JSON.stringify(history.sessions.map(one => one.state)))
    await click('configure')
    const gone = await until(home, text => /Not there any more/.test(text), 8000)
    check('the setup page says what is gone', /api\/\s*Not there any more/.test(gone), gone.slice(0, 500))
    await run(page, 'window.vajraBar.setupAccess("/etc", "edit"); window.vajraBar.setupAccess(".git/", "edit"); window.vajraBar.setupAccess(".env", "read"); window.vajraBar.setupSetting("git", "commit"); window.vajraBar.setupPorts("other", "1")')
    await sleep(500)
    mkdirSync(join(project, 'later'))
    await run(page, 'window.vajraBar.setupAll("edit", ["src/", "/etc", ".env"]); window.vajraBar.start("/somewhere", "shell", true)')
    await until(() => running.state().setup.edit.join(), text => text === 'api/,src/', 5000)
    check('allowing all allows what was on the page, and a start for another project is dropped', running.state().setup.edit.join() === 'api/,src/' && running.state().projects[0].running === 0, JSON.stringify(running.state().setup))
    await run(page, 'window.vajraBar.setupAccess("src/", "read")')
    await until(() => running.state().setup.edit.join(), text => text === 'api/', 5000)
    check('the page cannot allow what it was not shown', running.state().setup.edit.join() === 'api/', JSON.stringify(running.state().setup))
    database.close()

    // A tick for committing belongs to the project it was given in.
    await click('setup-done')
    await until(home, text => /History/.test(text))
    await click('commit')
    folder = join(root, 'second')
    mkdirSync(folder)
    execFileSync('git', ['init', '-q'], { cwd: folder })
    await click('open-project')
    await until(home, text => /Set up second/.test(text) && /Network/.test(text))
    await click('setup-done')
    await until(home, text => /History/.test(text))
    check('the commit box does not follow to another project', await run(page, 'document.getElementById("commit").checked') === false)
    await run(page, `window.vajraBar.project(${JSON.stringify(project)}, true)`)
    await until(home, text => /History/.test(text) && /^shop/.test(text))
    check('and is not ticked on the way back', await run(page, 'document.getElementById("commit").checked') === false)

    // The review preset hides nothing and passes every variable on: the page says so, and what it shows as hidden is.
    writeFileSync(join(root, 'config', 'vajra', 'config.json'), JSON.stringify({ version: 1, default: { preset: 'review' } }), { mode: 0o600 })
    await click('configure')
    const review = await until(home, text => /Set up shop/.test(text) && /Passthrough, from/.test(text))
    check('an agent with rules of its own is named', /Shell.*Codex: Passthrough, from their own configuration\. .*secrets included/.test(review ?? ''), String(review).slice(-900))
    await shot('setup-review')
    await pick('project-env', 'filtered')
    await until(() => value('project-env'), one => one === 'filtered')
    asked.length = 0
    answer = false
    await pick('project-env', '')
    await until(() => asked.length, count => count > 0, 5000)
    await sleep(600)
    check('going back to the usual asks when it loosens one, and a no keeps it', /Codex: .*secrets included/.test(asked.join()) && await value('project-env') === 'filtered', asked.join())
    answer = true
    await click('allow-none')
    await until(() => running.state().setup.edit.join(), text => text === '', 5000)
    await click('allow-all')
    await until(() => running.state().setup.edit.join(), text => text !== '', 5000)
    check('Allow all leaves the folded files alone', running.state().setup.edit.every(one => one.endsWith('/')) && running.state().setup.edit.includes('src/'), running.state().setup.edit.join())
    await click('setup-done')
    const five = await open('home-start-shell')
    const env5 = await five.do('cat .env server/.env')
    check('and with it the secrets are still hidden', env5.code !== 0 && !/secret/.test(env5.text), env5.text)
    await running.closeSession(five.key, false)

    // A folder saved earlier that now leads elsewhere, and a project that cannot be searched.
    renameSync(join(root, 'second'), join(root, 'second-real'))
    symlinkSync(project, join(root, 'second'))
    messages.length = 0
    await run(page, `window.vajraBar.project(${JSON.stringify(join(root, 'second'))}, true)`)
    await until(home, text => /^second/.test(text))
    const count = running.terminals.size
    await click('home-start-shell')
    await until(() => messages.join(), text => text !== '', 8000)
    check('a project that is now a link does not start', running.terminals.size === count && messages.length === 1, messages.join())
    await run(page, `window.vajraBar.project(${JSON.stringify(project)}, true)`)
    await until(home, text => /^shop/.test(text))
    chmodSync(project, 0o300)
    messages.length = 0
    await click('home-start-shell')
    await until(() => messages.join(), text => text !== '', 8000)
    chmodSync(project, 0o755)
    check('nor one that cannot be read', running.terminals.size === count && messages.length === 1, messages.join())
  } finally {
    await running.shutdown()
  }
}

app.on('window-all-closed', () => {})
app.whenReady().then(main).then(() => app.exit(results.every(Boolean) ? 0 : 1), error => {
  process.stdout.write(`project smoke failed: ${error?.stack ?? error}\n`)
  app.exit(1)
})

// End to end with a real window engine, a real `vajra` and a real confined shell. Nothing is shown on
// the screen and the person's clipboard, state and configuration are not touched.
//   VAJRA_DESKTOP_VAJRA=$(command -v vajra) npm run smoke
// Started by run.mjs.
import { app, clipboard } from 'electron'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { createServer } from 'node:net'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepare, startApp } from '../../dist/main/app.js'
import { findExecutable, findUsable } from '../../dist/main/vajra.js'

// The folder is made and removed by run.mjs: the window engine writes into it while it exits.
const root = process.env.VAJRA_SMOKE_ROOT
if (root === undefined) throw new Error('use "npm run smoke"')
for (const name of ['state', 'config', 'data', 'project', 'elsewhere']) mkdirSync(join(root, name), { recursive: true })
const project = join(root, 'project')
writeFileSync(join(project, 'hello.txt'), 'hello\n')
// Stand-ins for the agents, so no check can ever update or sign in to the real ones.
const fakes = join(root, 'fakes')
mkdirSync(fakes)
writeFileSync(join(fakes, 'claude.version'), '1.0.0')
for (const name of ['claude', 'codex', 'opencode']) {
  writeFileSync(join(fakes, name), `#!/bin/sh
at='${fakes}/${name}.version'
next='${fakes}/${name}.next'
fail='${fakes}/${name}.fail'
case "$1" in
  --version) cat "$at" 2>/dev/null || printf '3.0.0\\n' ;;
  update|upgrade)
    printf 'inside=%s\\n' "\${VAJRA_GUARD:-no}"
    i=1
    while [ "$i" -le 3 ]; do
      printf 'step %s\\n' "$i"
      sleep 1
      i=$((i+1))
    done
    if [ -f "$fail" ]; then
      printf 'fake failure reason\\n' >&2
      exit 1
    fi
    printf 'fake update done\\n'
    if [ -f "$next" ]; then cat "$next" > "$at"; else printf '1.1.0' > "$at"; fi
    ;;
  auth)
    if [ "$2" = list ]; then printf '[{"name":"Fake <b>Cloud</b>","connections":[{"method":"key","label":"private"}]}]\\n'
    else printf '{"loggedIn": true}\\n'; fi ;;
esac
`)
  chmodSync(join(fakes, name), 0o755)
}
// And an installed vajra with its own npm, which stand in front of the real ones. The app itself runs the real vajra.
const realVajra = process.env.VAJRA_DESKTOP_VAJRA ?? findExecutable('vajra', process.env.PATH)
const prefix = join(root, 'prefix')
const installedVajra = join(prefix, 'lib/node_modules/@codekalakaars/vajra')
mkdirSync(installedVajra, { recursive: true })
mkdirSync(join(prefix, 'bin'))
writeFileSync(join(prefix, 'version'), '0.0.1')
writeFileSync(join(installedVajra, 'cli.js'), `#!/bin/sh\ncat '${prefix}/version'\n`)
writeFileSync(join(prefix, 'bin/npm'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${prefix}/asked'\nsleep 3\nprintf '3.0.0' > '${prefix}/version'\n`)
for (const file of [join(installedVajra, 'cli.js'), join(prefix, 'bin/npm')]) chmodSync(file, 0o755)
symlinkSync(join(installedVajra, 'cli.js'), join(prefix, 'bin/vajra'))
symlinkSync(findExecutable('node', process.env.PATH), join(prefix, 'bin/node'))
const env = { ...process.env, VAJRA_DESKTOP_VAJRA: realVajra, PATH: `${prefix}/bin:${fakes}:${process.env.PATH}`, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), SHELL: '/bin/bash' }

// With a display to reach, this run would open windows on it and write over the person's clipboard.
if (process.env.DISPLAY !== undefined || process.env.WAYLAND_DISPLAY !== undefined) {
  process.stdout.write('refusing to run with a display: use "npm run smoke"\n')
  app.exit(2)
  throw new Error('a display is set')
}
app.setPath('userData', join(root, 'data'))
prepare()

const results = []
const check = (name, passed, detail = '') => {
  results.push(passed)
  process.stdout.write(`${passed ? 'ok  ' : 'FAIL'} ${name}${passed || detail === '' ? '' : `  [${detail}]`}\n`)
}
const sleep = ms => new Promise(done => setTimeout(done, ms))
async function until(read, wanted, ms = 30_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await read().catch(() => undefined)
    if (value !== undefined && wanted(value)) return value
    if (Date.now() > end) return value
    await sleep(200)
  }
}
/** Live processes whose command line names this run's folder. */
const leftovers = () => readdirSync('/proc').filter(name => /^\d+$/.test(name) && Number(name) !== process.pid).flatMap(pid => {
  try {
    const line = readFileSync(`/proc/${pid}/cmdline`, 'utf-8').replaceAll('\0', ' ')
    return line.includes(project) ? [`${pid} ${line.slice(0, 120)}`] : []
  } catch { return [] }
})
/** Dashboards started with this run's state folder. */
const dashboards = () => readdirSync('/proc').filter(name => /^\d+$/.test(name)).filter(pid => {
  try {
    return readFileSync(`/proc/${pid}/environ`, 'utf-8').split('\0').includes(`XDG_STATE_HOME=${env.XDG_STATE_HOME}`)
      && readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0').includes('ui')
  } catch { return false }
})
/** Files under the state folder that hold `text`. */
const holding = (folder, text) => readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
  const path = join(folder, entry.name)
  if (entry.isDirectory()) return holding(path, text)
  return entry.isFile() && readFileSync(path).includes(text) ? [path] : []
})
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const sandboxed = contents => {
  const status = readFileSync(`/proc/${contents.getOSProcessId()}/status`, 'utf-8')
  return /^Seccomp:\s+2$/m.test(status) && /^NoNewPrivs:\s+1$/m.test(status)
}
const run = (contents, code) => contents.executeJavaScript(code, true)

function type(contents, text) {
  for (const char of text) {
    const keyCode = char === '\r' ? 'Enter' : char
    const modifiers = /[A-Z]/.test(char) ? ['shift'] : []
    contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    contents.sendInputEvent({ type: 'char', keyCode: char, modifiers })
    contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
}
function press(contents, keyCode, modifiers) {
  contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
  contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
}

async function main() {
  const { programs, problem } = await findUsable(env)
  if (programs === null) throw new Error(`${problem} Or set VAJRA_DESKTOP_VAJRA.`)
  const asked = []
  const messages = []
  let answer = true
  let chosen = 0
  // The app as an AppImage that finds an update; nothing here reaches the network.
  const appFile = join(root, 'apps', 'Vajra-Desktop.AppImage')
  mkdirSync(dirname(appFile))
  writeFileSync(appFile, 'the old version', { mode: 0o755 })
  const signer = generateKeyPairSync('ed25519')
  const newVersion = Buffer.alloc(3 * 1024 * 1024, 'new')
  const release = JSON.stringify({ product: 'vajra-desktop', arch: 'x64', version: '9.0.0', url: 'https://example.invalid/new', size: newVersion.length, sha512: createHash('sha512').update(newVersion).digest('hex') })
  const signed = key => JSON.stringify({ release, signature: sign(null, Buffer.from(`vajra-desktop update v1\n${release}`), key).toString('base64') })
  let published = null
  const restarts = []
  const self = {
    version: '1.0.0', file: appFile, feed: 'https://example.invalid/latest.json', trust: [signer.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')],
    menu: { entry: join(root, 'share', 'applications', 'vajra-desktop.desktop'), icon: join(root, 'share', 'icons', 'vajra-desktop.png') }, icon: fileURLToPath(new URL('../../assets/icon.png', import.meta.url)),
    get: async url => Object.defineProperty(String(url).endsWith('.json') ? new Response(published ?? '', { status: published === null ? 404 : 200 }) : new Response(newVersion), 'url', { value: String(url) }),
    restart: () => { restarts.push(readFileSync(appFile).equals(newVersion)) },
  }
  const running = await startApp({
    self,
    programs, problem, env, appRoot: fileURLToPath(new URL('../..', import.meta.url)), show: true, pollMs: 700,
    dataDir: join(root, 'data', 'vajra'), find: () => findUsable(env), latest: async id => id === 'claude' ? '1.1.0' : '3.0.0',
    chooseFolder: async () => { chosen += 1; return project },
    confirm: async (_window, message) => { asked.push(message); return answer },
    tell: (_window, message) => { messages.push(message); process.stdout.write(`app said: ${message}\n`) },
    notify: () => {},
  })
  const { bar, dashboard } = running

  if (process.env.VAJRA_SMOKE_HOLD === '1') {
    await running.newSession('shell')
    const held = [...running.terminals.keys()][0]
    await until(() => run(running.terminals.get(held).view.webContents, 'window.vajraScreen()'), text => /[$#>] ?$/m.test(text))
    process.stdout.write(`holding ${JSON.stringify({ root, pid: running.sessions.pid(held), project })}\n`)
    await new Promise(() => {})
  }

  try {
    const page = await until(() => run(dashboard.webContents, 'document.body.innerText'), text => /No sessions yet|Sessions/.test(text))
    check('the dashboard loads in the app', /No sessions yet/.test(page ?? ''), String(page).slice(0, 80))
    check('the dashboard signed in and left no token in its address', await until(() => run(dashboard.webContents, 'location.hash + "|" + document.body.innerText'), text => text.startsWith('|') && !/sign-in|fresh sign/i.test(text)) !== undefined)
    check('the bar view is sandboxed', sandboxed(bar.webContents))
    check('the dashboard view is sandboxed', sandboxed(dashboard.webContents))

    const startup = await until(async () => { await running.poll(); return running.state() }, state => state.tools.length === 4 && !state.checking, 30_000)
    const outdatedCount = startup.tools.filter(tool => tool.outdated === true).length
    const countLabel = await until(() => run(bar.webContents, 'document.getElementById("settings").textContent'), text => text === `Settings · ${outdatedCount}`, 10_000)
    check('the settings button shows how many tools are outdated', outdatedCount > 0 && countLabel === `Settings · ${outdatedCount}`, `${outdatedCount} ${countLabel}`)

    const sideText = () => run(bar.webContents, 'document.getElementById("project-list").innerText')
    const homeText = () => run(bar.webContents, 'document.getElementById("home").innerText')
    const first = await homeText()
    check('with no project open, the app asks for one and starts nothing', /Open a project/.test(first) && await run(bar.webContents, 'document.querySelectorAll("[data-agent]").length') === 0 && !dashboard.getVisible(), first.slice(0, 200))

    const key = await run(bar.webContents, 'window.vajraBar.state().then(state => window.vajraBar.start(state.current, "shell"))').then(() => until(async () => [...running.terminals.keys()][0], found => found !== undefined))
    check('the bar starts a shell', key !== undefined)
    const terminal = running.terminals.get(key).view.webContents
    const screen = () => run(terminal, 'window.vajraScreen()')
    const pid = running.sessions.pid(key)
    // Only a loaded view has its process, so wait for the prompt before looking at it.
    await until(screen, text => /[$#>] ?$/m.test(text))
    check('the terminal view is sandboxed', sandboxed(terminal))
    terminal.focus()
    await sleep(500)

    type(terminal, 'echo guard=${VAJRA_GUARD:+yes} dash=$VAJRA_DASHBOARD sum=$((6*7))\r')
    const echoed = await until(screen, text => /sum=42/.test(text.replace(/echo guard[^\n]*/g, '')))
    check('typing reaches a shell confined by Vajra, and its output comes back', /guard=yes dash=\d? ?sum=42|guard=yes .*sum=42/.test(echoed), echoed.slice(-200))
    type(terminal, 'ls -d ~/.ssh >/dev/null 2>&1 && echo ssh=seen || echo ssh=hidden-$((1+1))\r')
    check('the home directory outside the project stays hidden', /ssh=hidden-2/.test(await until(screen, text => /ssh=(seen|hidden-2)\b/.test(text.replace(/ls -d[^\n]*/g, '')))))

    const listed = await until(async () => { await running.poll(); return running.state() }, () => true)
    const seen = await until(() => run(dashboard.webContents, 'document.body.innerText'), text => /project/.test(text))
    check('the session appears in the dashboard', /project/.test(seen ?? ''), String(seen).slice(0, 120))
    check('the app can match the session to its terminal', await until(async () => {
      await running.poll()
      const address = running.address()
      const body = await fetch(`${address.origin}/api/sessions`, { headers: { authorization: `Bearer ${address.token}` } }).then(res => res.json())
      return body.sessions.map(one => one.pid)
    }, pids => pids.includes(pid)).then(pids => pids?.includes(pid) === true), `terminal pid ${pid}`)
    check('nothing is counted as waiting', listed.waiting === 0)
    const side = await until(sideText, text => /Shell/.test(text), 8000)
    check('the project is in the sidebar with its running session', /^project\s+1 running\s+\+ New session\s+Shell\s+running$/.test(side.trim()) && running.state().current === project, side)
    await run(bar.webContents, 'window.vajraBar.project("/etc"); window.vajraBar.session("nothing"); window.vajraBar.forgetProject("/etc"); window.vajraBar.project(3)')
    await sleep(300)
    check('the bar cannot name a folder the app does not list', running.state().current === project && running.state().projects.length === 1)
    const kept = holding(env.XDG_STATE_HOME, running.address().token)
    check('the dashboard token is written to no file', kept.length === 0, kept.join())
    check('the app runs one dashboard of its own', dashboards().length === 1, dashboards().join())

    type(terminal, 'command -v vajra-paste || echo images-$((4+4))\r')
    check('the session cannot ask for a copied image', /images-8/.test(await until(screen, text => /images-8|\/vajra-paste/.test(text), 8000)))

    // Ctrl+V must reach the program as its own byte (agents read pasted images with it).
    type(terminal, 'stty raw -echo; printf "raw-%s " ready; head -c1 | od -An -tx1; stty sane\r')
    await until(screen, text => /raw-ready/.test(text))
    await run(terminal, 'window.seen = []; for (const t of ["keydown","paste"]) document.addEventListener(t, e => window.seen.push(t + ":" + e.key + ":" + e.keyCode + ":" + e.ctrlKey), true); 1')
    press(terminal, 'V', ['control'])
    const byte = await until(screen, text => /raw-ready\s+[0-9a-f]{2}/.test(text), 8000)
    check('Ctrl+V reaches the program as a key', /raw-ready\s+16/.test(byte), await run(terminal, 'window.seen.join()') + ' | ' + byte.trim().slice(-120))

    await clipboard.writeText('echo pasted-$((2+3))')
    press(terminal, 'V', ['control', 'shift'])
    await sleep(500)
    type(terminal, '\r')
    check('Ctrl+Shift+V pastes the clipboard', /pasted-5/.test(await until(screen, text => /pasted-5/.test(text), 8000)))
    await clipboard.writeText('echo hidden-$((4+5))\x0f')
    press(terminal, 'V', ['control', 'shift'])
    await sleep(1200)
    const unrun = !/hidden-9/.test(await screen())
    type(terminal, '\r')
    check('a hidden key press in copied text is not pressed', unrun && /hidden-9/.test(await until(screen, text => /hidden-9/.test(text), 8000)))
    const before = asked.length
    answer = false
    await clipboard.writeText('echo no-$((1+1))\necho no-$((2+2))\n')
    press(terminal, 'V', ['control', 'shift'])
    await sleep(1200)
    check('a paste of several lines is asked about, and refusing sends nothing', asked.length === before + 1 && !/no-2|no-4/.test(await screen()))
    answer = true

    // What the program in the terminal prints must not reach the clipboard or open anything.
    await clipboard.writeText('untouched')
    type(terminal, 'printf "\\033]52;c;%s\\007\\033]0;fake title\\007osc-%s\\n" ZXZpbA== done\r')
    await until(screen, text => /osc-done/.test(text))
    await sleep(300)
    check('a program cannot write the clipboard from the terminal', await clipboard.readText() === 'untouched')

    // As if the terminal view itself were taken over.
    const reach = await run(terminal, `(async () => ({
      node: typeof require + ' ' + typeof process,
      bar: typeof window.vajraBar,
      bridge: Object.keys(window.vajraTerminal).sort().join(),
      opened: String(window.open('https://example.com')),
      fetched: await fetch(${JSON.stringify(running.address().origin)} + '/api/sessions').then(() => 'reached', () => 'blocked'),
    }))()`)
    check('a terminal view has no Node, no bar bridge and no new windows', reach.node === 'undefined undefined' && reach.bar === 'undefined' && reach.opened === 'null', JSON.stringify(reach))
    check('a terminal view has only its own five requests', reach.bridge === 'ack,input,onData,onExit,onPaste,ready,resize', reach.bridge)
    check('a terminal view cannot call the dashboard', reach.fetched === 'blocked')
    // WebRTC does not go through the filter that stops ordinary requests.
    const heard = { udp: 0, tcp: 0 }
    const udp = createSocket('udp4').on('message', () => { heard.udp += 1 })
    const tcp = createServer(socket => { heard.tcp += 1; socket.on('error', () => {}) })
    await Promise.all([new Promise(done => udp.bind(0, '127.0.0.1', done)), new Promise(done => tcp.listen(0, '127.0.0.1', done))])
    for (const contents of [terminal, bar.webContents, dashboard.webContents]) {
      await run(contents, `(async () => {
        const turn = (port, transport) => ({ urls: 'turn:127.0.0.1:' + port + '?transport=' + transport, username: 'DATA', credential: 'x' })
        const peer = new RTCPeerConnection({ iceServers: [turn(${udp.address().port}, 'udp'), turn(${tcp.address().port}, 'tcp')] })
        peer.createDataChannel('x')
        const offer = await peer.createOffer()
        await peer.setLocalDescription(offer)
        // And straight to an address, with no server between.
        const far = new RTCPeerConnection()
        await far.setRemoteDescription(offer)
        const answer = await far.createAnswer()
        await peer.setRemoteDescription(answer)
        for (const line of ['candidate:1 1 udp 2122260223 127.0.0.1 ${udp.address().port} typ host', 'candidate:2 1 tcp 1518280447 127.0.0.1 ${tcp.address().port} typ host tcptype passive']) await peer.addIceCandidate({ candidate: line, sdpMid: '0', sdpMLineIndex: 0 })
      })().catch(() => {}); 1`)
      const found = await run(contents, '(async () => { const peer = new RTCPeerConnection(); peer.createDataChannel("x"); await peer.setLocalDescription(); await new Promise(done => setTimeout(done, 1500)); return (peer.localDescription.sdp.match(/a=candidate/g) ?? []).length })().catch(() => 0)')
      check('WebRTC finds no way out of a view', found === 0, `${contents.getURL().split('/#')[0]} ${found}`)
    }
    await sleep(3000)
    udp.close()
    tcp.close()
    check('no view can send data out through WebRTC', heard.udp === 0 && heard.tcp === 0, JSON.stringify(heard))

    const saving = []
    const seeSave = (_event, item) => saving.push(item)
    terminal.session.on('will-download', seeSave)
    await run(terminal, 'const a = document.createElement("a"); a.href = "data:text/plain,x"; a.download = "Vajra-update.sh"; a.click(); 1')
    await sleep(1500)
    const offered = saving.filter(item => { try { return item.getState() !== 'cancelled' } catch { return false } })
    for (const item of offered) item.cancel()
    terminal.session.off('will-download', seeSave)
    check('a terminal view cannot offer a file to save', offered.length === 0, String(offered.length))

    // A page that has dropped the app's own handlers, on the keys and clicks that paste in a browser.
    await clipboard.writeText('copied-secret')
    await run(terminal, `window.got = []; window.addEventListener('paste', event => { got.push(event.clipboardData.getData('text/plain')); event.stopImmediatePropagation() }, true)
      window.addEventListener('keydown', event => { if (event.ctrlKey || event.shiftKey) event.stopImmediatePropagation() }, true); 1`)
    press(terminal, 'V', ['control'])
    await sleep(500)
    for (const type of ['mouseDown', 'mouseUp']) terminal.sendInputEvent({ type, button: 'middle', x: 60, y: 60, clickCount: 1 })
    await sleep(700)
    check('a taken-over terminal view gets no clipboard from Ctrl+V or a middle click', await run(terminal, 'got.length') === 0, await run(terminal, 'got.join()'))

    await run(terminal, 'location.href = "https://example.com/"; 1')
    await sleep(700)
    check('a terminal view cannot be navigated away', terminal.getURL() === `vajra-app://term-${key}/`, terminal.getURL())

    const inside = await run(dashboard.webContents, 'typeof require + " " + typeof window.vajraBar + " " + typeof window.vajraTerminal + " " + String(window.open("https://example.com"))')
    check('the dashboard view has no bridge into the app and opens no window', inside === 'undefined undefined undefined null', inside)
    const home = dashboard.webContents.getURL()
    await run(dashboard.webContents, 'location.href = "https://example.com/"; 1')
    await sleep(700)
    check('the dashboard view cannot leave the dashboard', dashboard.webContents.getURL() === home, dashboard.webContents.getURL())

    const size = async () => {
      type(terminal, 'clear; stty size\r')
      await sleep(700)
      // The wait above lets "clear" take the last answer away; a busy machine may need longer for the new one.
      return (await until(async () => /^(\d+) (\d+)$/m.exec(await screen()) ?? undefined, found => found !== undefined))?.slice(1).map(Number)
    }
    running.window.setSize(1500, 800)
    await sleep(800)
    const wide = await size()
    check('the terminal and the dashboard sit beside the projects', running.terminals.get(key).view.getBounds().x === 248 && dashboard.getVisible() && dashboard.getBounds().x > 248, JSON.stringify([running.window.getContentSize(), running.terminals.get(key).view.getBounds(), dashboard.getVisible(), dashboard.getBounds()]))
    running.window.setSize(900, 550)
    await sleep(800)
    const narrow = await size()
    check('a resized window resizes the terminal', wide !== undefined && narrow !== undefined && narrow[0] < wide[0] && narrow[1] < wide[1], `${wide} then ${narrow}`)

    type(terminal, 'seq 1 400000; echo flood-$((3+4))\r')
    check('heavy output arrives in full without stalling', /flood-7/.test(await until(screen, text => /flood-7/.test(text), 90_000)))

    // A restart from the dashboard replaces what is inside; the terminal and its process stay.
    const address = running.address()
    const auth = { authorization: `Bearer ${address.token}` }
    const id = (await fetch(`${address.origin}/api/sessions`, { headers: auth }).then(res => res.json())).sessions.find(one => one.pid === pid).id
    type(terminal, 'export BEFORE=restart\r')
    await sleep(500)
    const restarted = await fetch(`${address.origin}/api/sessions/${id}/restart`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}' })
    await sleep(3000)
    type(terminal, 'clear; echo again-$((4+5)) before=${BEFORE:-gone}\r')
    const after = await until(screen, text => /again-9 before=/.test(text), 20_000)
    check('a restart from the dashboard keeps the same terminal working', restarted.ok && /again-9 before=gone/.test(after) && alive(pid), `${restarted.status} ${after.trim().slice(-160)}`)
    running.reloadPages()
    await until(() => run(terminal, 'typeof window.vajraScreen === "function" && !/again-9/.test(window.vajraScreen())').catch(() => false), done => done === true, 10_000)
    running.sessions.input(key, 'echo reloaded-$((4+4)); stty size\r')
    const fresh = await until(screen, text => /reloaded-8\s+\d+ \d+/.test(text), 8000)
    const real = await run(terminal, 'document.getElementById("terminal").clientWidth > 0')
    check('loading the pages again keeps the session working', real && /reloaded-8\s+(?!24 80)\d+ \d+/.test(fresh) && alive(pid), fresh.trim().slice(-160))
    const oldAddress = running.address()
    running.restartDashboard()
    const newAddress = await until(async () => running.address(), one => one !== null && one.origin !== oldAddress.origin, 20_000)
    const refused = await fetch(oldAddress.origin).then(() => false, () => true)
    check('the dashboard can be started again under a running session', newAddress !== null && newAddress.origin !== oldAddress.origin && refused && alive(pid))

    // The bar has what the dashboard's header had, and the header is gone.
    const barText = () => run(bar.webContents, '[...document.querySelectorAll("header button")].filter(one => one.offsetParent !== null).map(one => one.textContent).join("|")')
    // 0.0.2 has no helpers page, so the bar must not offer one.
    const hasHelpers = await run(dashboard.webContents, 'document.getElementById("helpers-toggle") !== null')
    const barNow = await until(barText, text => /Machine/.test(text), 15_000)
    check('the bar shows the machine, and leaves the helpers to the settings', /Machine/.test(barNow) && !/Helpers/.test(barNow), barNow)
    const header = await run(dashboard.webContents, 'document.querySelector("body>header").offsetHeight + " " + [...document.querySelectorAll("body>header *")].filter(one => one.id !== "status" && one.offsetHeight > 0).map(one => one.id || one.tagName).join()')
    check('the dashboard has no second bar', /^0 /.test(header), header)
    const dialogHeight = id => run(dashboard.webContents, `(() => { const box = document.getElementById("${id}"); return box !== null && box.open ? box.offsetHeight : 0 })()`)
    await run(bar.webContents, 'document.getElementById("machine").click()')
    check("the bar opens the dashboard's machine dialog", await until(() => dialogHeight('system-dialog'), height => height > 0, 8000) > 0)
    await run(dashboard.webContents, 'document.getElementById("system-dialog").close()')

    const settingsText = () => run(bar.webContents, 'document.getElementById("settings-page").innerText')
    const click = (selector) => run(bar.webContents, `document.querySelector(${JSON.stringify(selector)}).click()`)
    const checkNow = async () => {
      await until(() => run(bar.webContents, 'document.getElementById("check").disabled'), disabled => disabled === false, 10_000)
      await click('#check')
    }
    await click('#settings')
    const settings = await until(settingsText, text => /1\.1\.0 available/.test(text) && /up to date/.test(text) && /Clipboard images/.test(text), 30_000)
    check('the settings show each tool, what is newer, and the defaults', /Claude Code\s*1\.0\.0 · 1\.1\.0 available · signed in/.test(settings) && /Codex\s*3\.0\.0 · up to date/.test(settings) && /Clipboard images/.test(settings), settings.slice(0, 400))
    check('OpenCode names its connected provider, as plain text', /OpenCode\n[^\n]* · Fake <b>Cloud<\/b>/.test(settings) && !/private/.test(settings), settings.slice(0, 600))
    const signs = await run(bar.webContents, '[...document.querySelectorAll("#tools .item")].map(one => one.querySelector(".name").textContent + "=" + one.querySelector(".sign").className.slice(5)).join()')
    check('each tool has a sign for whether it needs the person', /Claude Code=new/.test(signs) && /Codex=ok/.test(signs), signs)
    check('what is not needed at a glance is folded away', !/Installed at|Show in projects|Sign in again|AI providers|Your own sign-in|Codex helpers/.test(settings), settings.slice(0, 600))
    await click('#more-opencode')
    const unfolded = await until(settingsText, text => /Installed at/.test(text), 5000)
    check('a row unfolds to where the tool is, its providers and the rest', unfolded.includes('Fake <b>Cloud</b> (API key)') && /Show in projects/.test(unfolded) && /Add provider/.test(unfolded) && !/private/.test(unfolded), unfolded.slice(0, 600))
    const refolded = async () => { await click('#more-opencode'); return until(settingsText, text => !/Installed at/.test(text), 5000) }
    check('and folds again', !/Installed at/.test(await refolded()))
    // What the lines of an unfolded row say, and whether every control there has a name and its sentence for a screen reader.
    const lines = id => run(bar.webContents, `(() => {
      const item = document.getElementById("more-${id}").closest(".item")
      return [...item.querySelectorAll(".more > .item > .row")].map(row => {
        const control = row.querySelector("button, input")
        const about = (control?.getAttribute("aria-describedby") ?? "").split(" ").map(one => document.getElementById(one)?.textContent ?? "").join(" ")
        return { name: row.querySelector(".name").textContent, says: [...row.querySelectorAll(".sub")].map(one => one.textContent).join(" "), sign: row.querySelector(".sign").className.slice(5), control: control === null ? null : control.getAttribute("aria-label"), about }
      })
    })()`)
    await click('#more-claude')
    const claudeLines = await until(() => lines('claude'), found => found.length > 0, 5000)
    const ownLine = claudeLines.find(one => one.name === 'Your own sign-in')
    check('the own sign-in says how it stands, when it is used and what its button does', ownLine?.sign === 'ok' && /^Signed in\. Used when you start Claude Code yourself\..*new tab/.test(ownLine.says) && ownLine.control === 'Sign in again to Claude Code', JSON.stringify(claudeLines))
    check('each control in an unfolded row is described by its own line', claudeLines.length === 2 && claudeLines.every(one => one.control !== null && one.about === one.says), JSON.stringify(claudeLines))
    await click('#more-codex')
    const codexLines = await until(() => lines('codex'), found => found.length > 0, 5000)
    const helperLine = codexLines.find(one => one.name === 'Sign-in for Codex helpers')
    const hasHelperSignIn = running.state().tools.find(one => one.id === 'codex').helperSignIn
    check('the sign-in for Codex helpers is a line of its own, optional, and apart from the own one', hasHelperSignIn === null ? helperLine === undefined : hasHelperSignIn === false && helperLine?.sign === '' && /^Not set up\. Only needed when/.test(helperLine.says) && /Your own stays as it is/.test(helperLine.says) && helperLine.control === 'Set up Codex helpers' && codexLines.some(one => one.name === 'Your own sign-in'), JSON.stringify([hasHelperSignIn, codexLines]))
    await run(bar.webContents, 'document.getElementById("show-codex").focus()')
    await click('#show-codex')
    const offLine = await until(async () => (await lines('codex')).find(one => one.name === 'Show in projects'), one => /^Off/.test(one?.says), 5000)
    check('leaving an agent out of projects is said on its line, and keeps the focus', /^Off\..*still installed/.test(offLine?.says) && offLine.sign === '' && running.state().hidden.includes('codex') && await run(bar.webContents, 'document.activeElement.id') === 'show-codex', JSON.stringify(offLine))
    await click('#show-codex')
    check('and it can be offered again', /^On\./.test((await until(async () => (await lines('codex')).find(one => one.name === 'Show in projects'), one => /^On/.test(one?.says), 5000))?.says) && !running.state().hidden.includes('codex'))
    await click('#more-claude')
    await click('#more-codex')
    check('the settings cover the terminal and the dashboard', [dashboard, running.terminals.get(key).view].every(view => !view.getVisible()))

    const shot = async name => { if (process.env.VAJRA_SMOKE_SHOTS) writeFileSync(join(process.env.VAJRA_SMOKE_SHOTS, `${name}.png`), (await bar.webContents.capturePage()).toPNG()) }
    await shot('settings')
    await sleep(3000)
    check('the machine stays on the bar while the settings are open', /Machine/.test(await barText()), JSON.stringify([running.state().panels, await run(dashboard.webContents, '(() => { const one = document.getElementById("system-toggle"); return [one.hidden, one.textContent, document.visibilityState, document.getElementById("status").textContent] })()')]))
    const section = await run(bar.webContents, '!document.getElementById("helpers-section").hidden')
    check('the settings offer helpers when there are any', section === hasHelpers, String(section))
    if (hasHelpers) {
      const covers = () => dashboard.getVisible() && dashboard.getBounds().x === 0
      await click('#helpers')
      const height = await until(() => dialogHeight('helpers-dialog'), found => found > 0, 8000)
      // Its rows arrive after it opens.
      await until(() => run(dashboard.webContents, 'document.querySelector("#helpers-body legend") !== null'), found => found === true, 8000)
      if (process.env.VAJRA_SMOKE_SHOTS) { await sleep(700); writeFileSync(join(process.env.VAJRA_SMOKE_SHOTS, 'helpers.png'), (await dashboard.webContents.capturePage()).toPNG()) }
      await until(() => run(dashboard.webContents, 'document.querySelector("#helpers-body legend") !== null'), found => found === true, 8000)
      const page = await run(dashboard.webContents, '(() => { const one = document.getElementById("helpers-dialog"); const box = one.getBoundingClientRect(); return { fills: box.x === 0 && box.y === 0 && Math.abs(box.width - innerWidth) < 20 && box.height === innerHeight, back: document.getElementById("helpers-close").textContent, colour: getComputedStyle(one).backgroundColor, aligned: document.getElementById("helpers-title").getBoundingClientRect().x === document.querySelector("#helpers-body legend").getBoundingClientRect().x } })()')
      check('they fill the page like the settings do', page.fills && page.aligned && page.back === 'Back to Settings' && page.colour === 'rgb(16, 18, 20)', JSON.stringify(page))
      check('helpers open inside the settings', height > 0 && covers() && running.state().settings)
      await run(dashboard.webContents, 'document.getElementById("helpers-close").click()')
      await until(async () => covers(), shown => shown === false, 5000)
      check('closing them goes back to the settings', !covers() && running.state().settings)
      await click('#helpers')
      await until(() => dialogHeight('helpers-dialog'), found => found > 0, 8000)
      await click('#settings')
      const left = await until(() => dialogHeight('helpers-dialog'), found => found === 0, 5000)
      check('the Settings button leaves them too', left === 0 && !covers() && running.state().settings)
    }
    const said = asked.length
    answer = false
    await click('[aria-label="Update Claude Code"]')
    await until(async () => asked.length, count => count > said, 10_000)
    await sleep(500)
    check('an update shows its command first, and refusing runs nothing', /Run "claude update"/.test(asked.at(-1)) && readFileSync(join(fakes, 'claude.version'), 'utf-8') === '1.0.0' && running.terminals.size === 1, String(asked.at(-1)))
    const told = messages.length
    await click('[aria-label="Update Vajra"]')
    const refusal = await until(async () => messages.slice(told).join(), text => text !== '', 10_000)
    check('Vajra is not updated under a running session', /Stop the running session/.test(refusal), refusal)
    answer = true
    const rowText = () => run(bar.webContents, 'document.getElementById("tools").innerText')
    await click('[aria-label="Update Claude Code"]')
    const progress = await until(rowText, text => /Claude Code/.test(text) && /Updating…/.test(text) && /step [123]/.test(text), 15_000)
    check('an update shows its progress in its row', /Updating…/.test(progress) && /step [123]/.test(progress), progress.slice(0, 300))
    const updated = await until(settingsText, text => /Claude Code\s*1\.1\.0 · up to date/.test(text) && /Updated 1\.0\.0 → 1\.1\.0/.test(text), 20_000)
    check('after an update the new version is shown', /Claude Code\s*1\.1\.0 · up to date/.test(updated) && /Updated 1\.0\.0 → 1\.1\.0/.test(updated), updated.slice(0, 300))
    await click('#details-claude')
    const details = await until(settingsText, text => /inside=no/.test(text) && /fake update done/.test(text), 5000)
    check('an update runs in its row, outside the sandbox', /inside=no/.test(details) && /fake update done/.test(details) && running.terminals.size === 1, details.slice(0, 400))

    writeFileSync(join(fakes, 'codex.version'), '2.0.0')
    writeFileSync(join(fakes, 'codex.fail'), '')
    await checkNow()
    const codexOutdated = await until(settingsText, text => /Codex\s*2\.0\.0 · 3\.0\.0 available/.test(text), 20_000)
    check('a newly outdated tool is shown after checking', /Codex\s*2\.0\.0 · 3\.0\.0 available/.test(codexOutdated), codexOutdated.slice(0, 400))
    const beforeFail = asked.length
    await click('[aria-label="Update Codex"]')
    await until(async () => asked.length, count => count > beforeFail, 10_000)
    const failed = await until(settingsText, text => /Update failed: Exited with code 1: fake failure reason/.test(text) && /Try again/.test(text), 20_000)
    check('a failed update shows its reason and Try again', /Update failed: Exited with code 1: fake failure reason/.test(failed) && /Try again/.test(failed), failed.slice(0, 400))
    await click('#details-codex')
    const failureDetails = await until(settingsText, text => /inside=no/.test(text) && /fake failure reason/.test(text), 5000)
    check('a failed update shows what the command printed', /inside=no/.test(failureDetails) && /fake failure reason/.test(failureDetails) && /step 3/.test(failureDetails), failureDetails.slice(0, 400))

    await sleep(300)
    await shot('updates')
    rmSync(join(fakes, 'codex.fail'), { force: true })
    writeFileSync(join(fakes, 'codex.next'), '3.0.0')
    writeFileSync(join(fakes, 'opencode.version'), '2.0.0')
    writeFileSync(join(fakes, 'opencode.next'), '3.0.0')
    await checkNow()
    const bothOutdated = await until(settingsText, text => /Codex\s*2\.0\.0 · 3\.0\.0 available/.test(text) && /OpenCode\s*2\.0\.0 · 3\.0\.0 available/.test(text), 20_000)
    check('Update all is shown when tools are outdated', /OpenCode\s*2\.0\.0 · 3\.0\.0 available/.test(bothOutdated) && await run(bar.webContents, '!document.getElementById("update-all").hidden') === true, bothOutdated.slice(0, 400))
    const beforeAll = asked.length
    await click('#update-all')
    await until(async () => asked.length, count => count > beforeAll, 10_000)
    await sleep(500)
    const allAsk = asked.at(-1)
    check('Update all asks once with every command', asked.length === beforeAll + 1 && /codex update/.test(allAsk) && /opencode upgrade/.test(allAsk) && /Vajra is not updated while a session is running/.test(allAsk), allAsk)
    const allProgress = await until(settingsText, text => /Codex/.test(text) && /OpenCode/.test(text) && /Updating…/.test(text), 15_000)
    check('Update all shows progress in each row', /Updating…/.test(allProgress), allProgress.slice(0, 300))
    const doneAll = await until(settingsText, text => /Codex\s*3\.0\.0 · up to date/.test(text) && /OpenCode\s*3\.0\.0 · up to date/.test(text) && (text.match(/Updated 2\.0\.0 → 3\.0\.0/g) ?? []).length >= 2, 30_000)
    check('Update all updates each tool in its row', /Codex\s*3\.0\.0 · up to date/.test(doneAll) && /OpenCode\s*3\.0\.0 · up to date/.test(doneAll) && (doneAll.match(/Updated 2\.0\.0 → 3\.0\.0/g) ?? []).length >= 2, doneAll.slice(0, 500))

    const pick = (name, value) => run(bar.webContents, `(() => { const list = document.getElementById("default-${name}"); list.value = "${value}"; list.dispatchEvent(new Event("change")) })()`)
    const shownDefault = name => run(bar.webContents, `document.getElementById("default-${name}").value`)
    answer = false
    const before2 = asked.length
    await pick('network', 'open')
    await until(async () => asked.length, count => count > before2, 8000)
    await sleep(1000)
    check('a default that loosens sessions is asked about, and refusing keeps it', asked.length === before2 + 1 && await shownDefault('network') === 'restricted')
    answer = true
    await pick('tracing', 'full')
    check('a default is saved for new sessions', await until(() => shownDefault('tracing'), value => value === 'full', 10_000) === 'full')
    await run(bar.webContents, 'window.vajraBar.setDefault("git", "commit"); window.vajraBar.tool("bash", "update"); window.vajraBar.tool("claude", "-c")')
    await sleep(500)
    check('the bar cannot ask for another setting, program or command', running.terminals.size === 1 && asked.length === before2 + 1)

    const startsOf = () => run(bar.webContents, '[...document.querySelectorAll("[id^=home-start-]")].map(one => one.textContent).join("|")')
    check('every agent can be started from the project', await startsOf() === 'Shell|Claude Code|OpenCode|Codex', await startsOf())
    await run(bar.webContents, 'window.vajraBar.showAgent("codex", false)')
    const without = await until(startsOf, text => !/Codex/.test(text), 5000)
    check('an agent can be left out of them', without === 'Shell|Claude Code|OpenCode' && /codex/.test(readFileSync(join(root, 'data', 'vajra', 'bar.json'), 'utf-8')), without)
    const selfText = () => run(bar.webContents, 'document.getElementById("self").innerText')
    check('the app shows its own version and that nothing newer is out', /Vajra Desktop 1\.0\.0\s*Up to date/.test(await until(selfText, text => /Up to date/.test(text), 5000)), await selfText())
    check('the place of its menu entry is kept from agents before there is one', await run(bar.webContents, 'document.querySelector(\'[aria-label="Add to the applications menu"]\') !== null') === true && running.ownFiles().join() === [appFile, self.menu.entry].join())
    await click('[aria-label="Add to the applications menu"]')
    const entry = await until(async () => readFileSync(self.menu.entry, 'utf-8'), text => text.includes(appFile), 5000)
    check('it adds itself to the applications menu', String(entry).includes(`Exec="${appFile}"`) && await until(selfText, text => /Vajra is in it/.test(text), 5000) !== undefined, String(entry))
    const stranger = generateKeyPairSync('ed25519').privateKey
    published = signed(stranger)
    await click('#check')
    const unsigned = await until(selfText, text => /Update failed/.test(text), 10_000)
    check('an update someone else signed is refused', /Update failed/.test(unsigned) && readFileSync(appFile, 'utf-8') === 'the old version' && await run(bar.webContents, 'document.getElementById("restart").hidden') === true, unsigned)
    await shot('update-failed')
    await run(bar.webContents, 'window.vajraBar.self("by-hand")')
    published = signed(signer.privateKey)
    await checkNow()
    const onlySaid = await until(selfText, text => /9\.0\.0 available/.test(text), 10_000)
    check('with automatic updates off, it only says there is one', /9\.0\.0 available/.test(onlySaid) && readFileSync(appFile, 'utf-8') === 'the old version' && JSON.parse(readFileSync(join(root, 'data', 'vajra', 'bar.json'), 'utf-8')).automatic === false, onlySaid)
    await run(bar.webContents, 'window.vajraBar.self("automatic")')
    const inPlace = await until(selfText, text => /9\.0\.0 is in place/.test(text), 20_000)
    check('with them on, it puts the new version in place while it runs', /9\.0\.0 is in place/.test(inPlace) && readFileSync(appFile).equals(newVersion) && readdirSync(dirname(appFile)).length === 1, inPlace)
    await shot('update-ready')
    check('and the bar offers the restart', await run(bar.webContents, 'document.getElementById("restart").hidden') === false)
    const beforeRestart = asked.length
    answer = false
    await click('#restart')
    await until(async () => asked.length, count => count > beforeRestart, 5000)
    await sleep(300)
    check('restarting asks first while a session runs, and can be refused', asked.length === beforeRestart + 1 && /^Restart and stop 1 running session/.test(asked.at(-1)) && restarts.length === 0 && alive(pid), asked.at(-1))
    answer = true
    await click('#settings-close')
    check('closing the settings shows the terminal again', await until(async () => running.terminals.get(key).view.getVisible(), shown => shown === true, 5000) === true)

    // A program that asks the terminal thousands of questions and never reads the answers.
    const noisy = await running.newSession('shell')
    check('another session in an open project asks for no folder', chosen === 1 && running.terminals.get(noisy).view.getVisible(), String(chosen))
    const noisyView = running.terminals.get(noisy).view.webContents
    await until(() => run(noisyView, 'window.vajraScreen()'), text => /[$#>] ?$/m.test(text))
    noisyView.focus()
    let longest = 0
    let last = Date.now()
    const beat = setInterval(() => { longest = Math.max(longest, Date.now() - last); last = Date.now() }, 20)
    type(noisyView, 'stty raw -echo; for i in $(seq 20000); do printf "\\033[5n"; done; sleep 60\r')
    await sleep(9000)
    clearInterval(beat)
    longest = Math.max(longest, Date.now() - last)
    check('a program that floods the terminal with questions does not freeze the app', longest < 1500, `${longest} ms`)
    const cpu = process.cpuUsage()
    await sleep(2000)
    const used = process.cpuUsage(cpu)
    check('unread answers do not keep the app busy', (used.user + used.system) / 2e6 < 0.4, `${Math.round((used.user + used.system) / 2e4)}% of a core`)
    await running.closeSession(noisy, false)

    await running.closeSession(key, false)
    check('closing a terminal ends its session', await until(async () => !alive(pid) && leftovers().length === 0, done => done === true, 15_000) === true, leftovers().join(' ; '))

    await until(async () => { await running.poll(); return run(dashboard.webContents, 'document.body.innerText') }, () => true)

    // The project's history outlives its terminals.
    const history = await until(homeText, text => (text.match(/^Shell$/gm) ?? []).length >= 2 && !/running/.test(text), 15_000)
    check('with its sessions closed, the project shows its history', /^project\n/.test(history) && /History/.test(history) && !dashboard.getVisible(), history)
    await shot('history')
    const shownId = () => run(dashboard.webContents, 'document.querySelector("#session-list .session.selected")?.title ?? ""')
    const kept2 = running.state().projects[0].sessions
    check('every session that ran is in it', kept2.length === 2 && kept2.every(one => one.state === 'ended' && one.key === null), JSON.stringify(kept2))
    for (const past of kept2) {
      await run(bar.webContents, `document.getElementById(${JSON.stringify(`side-${past.id}`)}).click()`)
      const title = await until(shownId, text => text.endsWith(past.id), 8000)
      check('a past session opens in the dashboard', title.endsWith(past.id) && dashboard.getVisible() && dashboard.getBounds().x === 248, title)
    }
    if (process.env.VAJRA_SMOKE_SHOTS) { await sleep(500); writeFileSync(join(process.env.VAJRA_SMOKE_SHOTS, 'past.png'), (await dashboard.webContents.capturePage()).toPNG()) }

    // One command run from a terminal, in a folder never opened here.
    const elsewhere = join(root, 'elsewhere')
    execFileSync(programs.vajra, ['run', '--', 'true'], { cwd: elsewhere, env: { ...env, PATH: `${dirname(programs.node)}:${env.PATH}`, VAJRA_DASHBOARD: '0' }, stdio: 'ignore' })
    const others = await until(async () => { await running.poll(); return running.state().others }, list => list.some(one => one.path === elsewhere), 15_000)
    check('a folder used only from a terminal is set apart, not mixed in', others.length === 1 && others[0].path === elsewhere && running.state().projects.length === 1, JSON.stringify(others))
    await click('#others')
    await run(bar.webContents, `document.getElementById(${JSON.stringify(`project-${elsewhere}`)}).click()`)
    const command = others[0].sessions[0]
    await until(homeText, text => /^elsewhere\n/.test(text), 5000)
    await shot('elsewhere')
    await run(bar.webContents, `document.getElementById(${JSON.stringify(`side-${command.id}`)}).click()`)
    const commandShown = await until(shownId, text => text.endsWith(command.id), 8000)
    check('a command in the history opens in the dashboard too', command.title === 'true' && commandShown.endsWith(command.id), `${command.title} ${commandShown}`)
    check('only what was opened is kept in the list', JSON.stringify(JSON.parse(readFileSync(join(root, 'data', 'vajra', 'projects.json'), 'utf-8')).projects) === JSON.stringify([project]))

    // Far more folders than fit: only their list scrolls.
    const scrolls = await run(bar.webContents, `(() => {
      const list = document.getElementById('project-list')
      const row = list.querySelector('.project')
      for (let i = 0; i < 80; i += 1) list.append(row.cloneNode(true))
      list.scrollTop = 400
      return [list.scrollTop, document.documentElement.scrollHeight <= innerHeight, document.documentElement.scrollTop].join()
    })()`)
    check('a long list of projects scrolls on its own', scrolls === '400,true,0', scrolls)
    await run(bar.webContents, `window.vajraBar.project(${JSON.stringify(project)}, true)`)
    await until(homeText, text => /^project\n/.test(text), 5000)
    await click('#sidebar')
    check('the projects can be hidden', await until(() => run(bar.webContents, 'document.getElementById("projects").hidden'), hidden => hidden === true, 5000) === true)
    await click('#sidebar')
    await click('#settings')
    const beforeVajra = asked.length
    // The dashboard may count the closed session as running for a moment longer.
    await until(async () => { if (asked.length === beforeVajra) await click('[aria-label="Update Vajra"]'); await sleep(1000); return asked.length }, count => count > beforeVajra, 20_000)
    check('updating Vajra shows the whole command', asked.at(-1).includes(`npm install -g --prefix ${prefix} @codekalakaars/vajra@latest`), asked.at(-1))
    const during = await until(async () => running.state().tools.find(tool => tool.id === 'vajra').update.status, status => status === 'running', 5000)
    const toldBefore = messages.length
    const none = await running.newSession('shell')
    check('no session starts and the dashboard is stopped while Vajra is updated', during === 'running' && none === null && /being updated/.test(messages.slice(toldBefore).join()) && running.address() === null, JSON.stringify([during, none, running.address() === null]))
    const vajraDone = await until(settingsText, text => /Updated 0\.0\.1 → 3\.0\.0/.test(text), 20_000)
    const back = await until(async () => running.address(), one => one !== null, 20_000)
    check('after Vajra is updated the dashboard comes back', /Updated 0\.0\.1 → 3\.0\.0/.test(vajraDone) && back !== null && readFileSync(join(prefix, 'asked'), 'utf-8').trim() === `install -g --prefix ${prefix} @codekalakaars/vajra@latest`)

    await run(bar.webContents, `window.vajraBar.forgetProject(${JSON.stringify(project)})`)
    const apart = await until(async () => { await running.poll(); return running.state() }, one => one.others.some(row => row.path === project), 10_000)
    check('a project taken off the list keeps its history', apart.current === null && apart.projects.length === 0 && apart.others.find(row => row.path === project)?.sessions.length === 2)

    {
      const [askedBefore, tabs] = [asked.length, running.terminals.size]
      answer = false
      await run(bar.webContents, 'window.vajraBar.tool("codex", "helper-login")')
      const question = await until(async () => asked[askedBefore], one => one !== undefined, 5000)
      answer = true
      check('setting up Codex helpers says what one signs in to and what for, and does nothing on no', /^Set up Codex helpers\?[^]*sign in to ChatGPT once[^]*Your own Codex sign-in stays as it is[^]*vajra helper-login/.test(question ?? '') && running.terminals.size === tabs, question)
    }

    // The person's own configuration lets one agent write where the app's file is, and any session may start that one as a helper.
    {
      const configFile = join(root, 'config', 'vajra', 'config.json')
      const config = readFileSync(configFile, 'utf-8')
      const before = JSON.parse(config)
      writeFileSync(configFile, JSON.stringify({ ...before, agents: { ...before.agents, codex: { ...before.agents?.codex, grants: { write: [dirname(appFile)] } } } }))
      const saidBefore = messages.length
      const exposed = await running.newSession('shell')
      check('no session starts that could change the app itself', exposed === null && /Agents could change this app/.test(messages.slice(saidBefore).join()), messages.slice(saidBefore).join())
      writeFileSync(configFile, config)

      // Each project has a folder for its tools' caches, which only its own sessions may write.
      const cache = join(env.HOME, '.cache', 'vajra', 'projects', `${basename(project)}-${createHash('sha256').update(realpathSync(project)).digest('hex').slice(0, 12)}`)
      const inCache = join(cache, 'Vajra-Desktop.AppImage')
      const hadCache = existsSync(cache)
      writeFileSync(inCache, '')
      self.file = inCache
      const saidThen = messages.length
      const cached = await running.newSession('shell')
      check('nor one that could change it in this project alone', hadCache && cached === null && /Agents could change this app/.test(messages.slice(saidThen).join()), `${hadCache} ${messages.slice(saidThen).join()}`)
      self.file = appFile
      rmSync(inCache)
      if (cached !== null) await running.closeSession(cached, false)

      // Left like this for the session below: to read the app's file is not to change it.
      writeFileSync(configFile, JSON.stringify({ ...before, default: { ...before.default, grants: { ...before.default?.grants, read: [...(before.default?.grants?.read ?? []), dirname(appFile)] } } }))
    }

    const readable = await running.newSession('shell')
    check('one that may only read it does start', readable !== null, messages.at(-1))
    const second = [...running.terminals.keys()][0]
    const secondPid = running.sessions.pid(second)
    await until(() => run(running.terminals.get(second).view.webContents, 'window.vajraScreen()'), text => /[$#>] ?$/m.test(text))
    await run(bar.webContents, 'window.vajraBar.self("restart")').catch(() => {})
    await until(async () => restarts.length, count => count > 0, 30_000)
    check('the restart starts the new file, once everything has ended', restarts.join() === 'true' && !alive(secondPid), restarts.join())
    check('quitting ends every session', await until(async () => !alive(secondPid) && leftovers().length === 0, done => done === true, 15_000) === true, leftovers().join(' ; '))
    check('quitting stops the dashboard the app started', await until(async () => dashboards().length, left => left === 0, 10_000) === 0, dashboards().join())
  } finally {
    await running.shutdown()
  }
}

app.whenReady().then(main).then(
  () => app.exit(results.every(Boolean) ? 0 : 1),
  error => { process.stdout.write(`smoke failed: ${error.stack}\n`); app.exit(1) },
)
app.on('window-all-closed', () => {})

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * End to end: T3 Code's own server, started for real, runs a real thread whose agent is confined by
 * Vajra. Opt in with VAJRA_E2E_T3=1 (docs/t3-integration.md, "End-to-end check").
 *
 * Nothing here touches the developer's T3 Code: the server gets its own base directory, its own
 * HOME and a free loopback port; the T3 CLI (`t3 project`, `t3 thread`, the same API its web client
 * uses) drives it; and everything is stopped and removed at the end. Claude runs through the wrapper
 * `vajra wrappers install` writes, with this checkout's build behind it. OpenCode runs through
 * `vajra opencode-broker`, which T3's OpenCode provider is pointed at.
 *
 * It makes real model calls: one Claude thread (a one-word prompt, the instructions are a committed
 * CLAUDE.md in the scratch repository) and at most one OpenCode attempt, which may be refused with a
 * usage limit when OpenCode has no credential; confinement is proved by the OpenCode child's own
 * shell either way. Claude runs with your real HOME so it is signed in as you; its throwaway T3 HOME
 * is separate and holds a sentinel the agent must not see.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { projectCacheDir } = await import(pathToFileURL(join(dist, 'session', 'caches.js')).href)

function which(name, env = process.env) {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch { /* not here */ }
  }
  return null
}

/** Why this check cannot run here, or false when it can. Missing tools are named, never guessed. */
function skipReason() {
  if (process.env.VAJRA_E2E_T3 !== '1') {
    return 'set VAJRA_E2E_T3=1 to run: it starts a real T3 Code server and makes real, tiny model calls (see docs/t3-integration.md, "End-to-end check")'
  }
  if (process.platform !== 'linux') return 'Vajra confines on Linux only'
  const t3 = process.env.VAJRA_E2E_T3_BIN || which('t3')
  if (!t3 || !existsSync(t3)) return 't3 is not installed (put it on PATH or set VAJRA_E2E_T3_BIN to the extracted t3 binary)'
  if (!which('claude')) return 'claude is not installed'
  if (!which('opencode')) return 'opencode is not installed'
  const view = probeBubblewrap()
  if (!view.works) return `bubblewrap cannot build the view here: ${view.detail}`
  return false
}
const skip = skipReason()

const CLAUDE_MODEL = process.env.VAJRA_E2E_CLAUDE_MODEL || 'claude-haiku-5-5'
const OPENCODE_MODEL = process.env.VAJRA_E2E_OPENCODE_MODEL || 'opencode/big-pickle'

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** Run a command to completion on pipes; never throws on a non-zero exit. */
function run(command, args, { env, cwd, timeoutMs = 120_000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', c => { stdout += c })
    child.stderr.on('data', c => { stderr += c })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }) })
  })
}

/** The calls the agent made and what came back, from T3's own provider event log for its threads. */
function toolTranscript(dir) {
  const calls = []
  const results = []
  const seen = new Set()
  if (!existsSync(dir)) return { calls, results, raw: '' }
  let raw = ''
  for (const file of readdirSync(dir).filter(name => name.startsWith('events.'))) {
    const text = readFileSync(join(dir, file), 'utf8')
    raw += text
    for (const line of text.split('\n')) {
      const start = line.indexOf('{')
      if (start < 0) continue
      let parsed
      try { parsed = JSON.parse(line.slice(start)) } catch { continue }
      const walk = value => {
        if (!value || typeof value !== 'object') return
        if (value.wire_tool_inputs) {
          for (const [id, input] of Object.entries(value.wire_tool_inputs)) {
            if (!seen.has(`call${id}`)) { seen.add(`call${id}`); calls.push({ id, input }) }
          }
        }
        if (value.type === 'tool_result' && value.tool_use_id && !seen.has(`result${value.tool_use_id}`)) {
          seen.add(`result${value.tool_use_id}`)
          results.push({ id: value.tool_use_id, text: typeof value.content === 'string' ? value.content : JSON.stringify(value.content) })
        }
        for (const inner of Object.values(value)) walk(inner)
      }
      walk(parsed)
    }
  }
  return { calls, results, raw }
}

/** Every process whose command line contains `needle`, with its parent, read from /proc. */
function processesMatching(needle) {
  const found = []
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    try {
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ')
      if (cmdline.includes(needle)) found.push({ pid: Number(pid), cmdline })
    } catch { /* gone */ }
  }
  return found
}

/**
 * Every process on the host, from /proc: its parent, its state, its start time (so a reused pid is never
 * mistaken for the process that had it before) and its command line.
 */
function readProcesses() {
  const table = new Map()
  for (const name of readdirSync('/proc').filter(entry => /^\d+$/.test(entry))) {
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      const cmdline = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').join(' ').trim()
      table.set(Number(name), { pid: Number(name), state: fields[0], ppid: Number(fields[1]), start: fields[19], cmdline })
    } catch { /* gone while being read */ }
  }
  return table
}

/**
 * Follow everything that starts below `rootPid`. A confined session is found by its ancestry while it
 * runs, so it can still be named after its parent has died and it has been handed to init, which a
 * command-line match alone cannot do for the shell and the `sleep` inside the sandbox.
 */
function watchTree(rootPid) {
  const seen = new Map()
  let running = true
  const sample = () => {
    const table = readProcesses()
    const children = new Map()
    for (const process of table.values()) children.set(process.ppid, [...(children.get(process.ppid) ?? []), process])
    const queue = [...(children.get(rootPid) ?? [])]
    while (queue.length > 0) {
      const process = queue.pop()
      seen.set(`${process.pid}:${process.start}`, process)
      queue.push(...(children.get(process.pid) ?? []))
    }
  }
  const loop = (async () => { while (running) { sample(); await delay(100) } })()
  return {
    /** What is known now; a later `since` names only what started after it. */
    mark: () => new Set(seen.keys()),
    since: mark => [...seen].filter(([key]) => !mark.has(key)).map(([, process]) => process),
    async stop() { running = false; await loop },
  }
}

/** The ones of `list` that are still running: same pid and start time, and not a zombie waiting to be reaped. */
function stillRunning(list) {
  const table = readProcesses()
  return list.filter(old => { const now = table.get(old.pid); return now !== undefined && now.start === old.start && now.state !== 'Z' && now.state !== 'X' })
}

/** Resolves with how long it took until `predicate` held, or null when it did not within `timeoutMs`. Never throws. */
async function settlesWithin(predicate, timeoutMs) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return Date.now() - started
    await delay(100)
  }
  return null
}

/** The names Vajra's own private directories carry; none may outlive the session that made them. */
const PRIVATE_NAMES = /^(vajra-(net|shims|home|gitconfig|guard)-|view-tmp-)/
const leftoverDirectories = parents => parents.flatMap(parent => {
  try { return readdirSync(parent).filter(name => PRIVATE_NAMES.test(name)).map(name => join(parent, name)) } catch { return [] }
})

describe('T3 Code end to end: the agents it starts run confined by Vajra', { skip, timeout: 900_000 }, () => {
  let root
  let base
  let throwawayHome
  let repo
  let wrapper
  let t3Port
  let brokerPort
  let brokerPassword
  let decoyPort
  let projectId
  let t3Process
  let mainServer
  let goThreadId
  let goSession = []
  let brokerProcess
  const brokerLines = []
  const decoy = createServer(socket => socket.end('decoy\n'))
  const t3Bin = process.env.VAJRA_E2E_T3_BIN || which('t3')
  const realClaude = which('claude')
  const realHome = homedir()
  const cleanEnv = extra => {
    // No window can open, and nothing of the developer's T3 Code reaches the throwaway one.
    const env = { ...process.env, ...extra }
    for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'T3CODE_HOME', 'T3CODE_PORT', 'T3CODE_HOST']) delete env[name]
    return env
  }
  const t3Env = () => cleanEnv({ HOME: throwawayHome, T3CODE_HOME: base })
  /** T3's own CLI against one throwaway server: its base directory, never the developer's. */
  const t3On = (server, args, options = {}) => run(t3Bin, [...args, '--base-dir', server.base], { env: cleanEnv({ HOME: server.home, T3CODE_HOME: server.base }), cwd: root, ...options })
  const t3 = (args, options = {}) => t3On({ base, home: throwawayHome }, args, options)
  let mainTree
  const extraRoots = []

  /** Start a T3 server on its own base directory, HOME and port, with the given provider instances. */
  const launchServer = async ({ base: serverBase, home, port, instances, env = {} }) => {
    mkdirSync(join(serverBase, 'userdata'), { recursive: true })
    mkdirSync(join(serverBase, 'worktrees'), { recursive: true })
    mkdirSync(home, { recursive: true })
    writeFileSync(join(serverBase, 'userdata', 'settings.json'), JSON.stringify({ providerInstances: instances }, null, 2))
    const server = { base: serverBase, home, port, log: '', process: null }
    server.process = spawn(t3Bin, ['serve', '--host', '127.0.0.1', '--port', String(port), '--base-dir', serverBase, '--no-browser'], { env: cleanEnv({ HOME: home, T3CODE_HOME: serverBase, ...env }), cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    // The server prints a one-time pairing URL; it is a credential for the throwaway server only, and is kept out of any failure output anyway.
    const onData = chunk => { server.log = (server.log + String(chunk)).slice(-20_000) }
    server.process.stdout.on('data', onData)
    server.process.stderr.on('data', onData)
    server.exit = new Promise(resolve => server.process.once('exit', (code, signal) => resolve({ code, signal })))
    await waitFor(async () => {
      try { return (await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`)).status === 200 } catch { return false }
    }, 'the T3 server to answer', 90_000, () => server.log.replace(/token=\S+/g, 'token=<redacted>'))
    return server
  }

  /**
   * Call one of T3's MCP tools on a throwaway server, the way T3's own CLI does: a bearer session for the
   * `mcp-client` subject, minted from the server's own base directory, then JSON-RPC over `/mcp`. The token
   * only opens this throwaway server and never reaches a log.
   */
  const mcpTool = async (server, name, args) => {
    const issued = await t3On(server, ['auth', 'session', 'issue', '--token-only', '--subject', 'mcp-client', '--scope', 'orchestration:read', '--scope', 'orchestration:operate', '--ttl', '15m', '--label', 'vajra e2e'])
    assert.equal(issued.status, 0, `could not mint an MCP session: ${issued.stderr}`)
    const token = issued.stdout.trim()
    let sessionId
    let nextId = 1
    const rpc = async (method, params, notification = false) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(sessionId === undefined ? {} : { 'mcp-session-id': sessionId }) },
        body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id: nextId++ }), method, params }),
      })
      sessionId ??= response.headers.get('mcp-session-id') ?? undefined
      const text = await response.text()
      const data = text.trimStart().startsWith('{') ? text : (text.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).at(-1) ?? '')
      assert.ok(response.status < 300, `MCP ${method} answered ${response.status}: ${text.slice(0, 300)}`)
      return data === '' ? null : JSON.parse(data)
    }
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vajra-e2e', version: '0' } })
    await rpc('notifications/initialized', {}, true)
    const reply = await rpc('tools/call', { name, arguments: args })
    assert.equal(reply.error, undefined, `${name}: ${JSON.stringify(reply.error)}`)
    const result = reply.result
    const text = (result.content ?? []).map(part => part.text ?? '').join('')
    assert.notEqual(result.isError, true, `${name} failed: ${text}`)
    return result.structuredContent ?? JSON.parse(text)
  }

  /** The processes of a confined session: Vajra, bubblewrap, the guard, the agent and what it runs. T3's own are not Vajra's to end. */
  const isSession = process => !process.cmdline.startsWith(dirname(t3Bin)) && !/^npm /.test(process.cmdline) && /bwrap|vajra|shell-inner|(^|[/ ])claude( |$)|sleep 24\d/.test(process.cmdline)
  const describeProcesses = list => list.map(process => `${process.pid} ${process.cmdline.slice(0, 160)}`).join('\n')
  /** The throwaway worktree T3 made for a thread, once it exists. */
  const worktreeOf = (server, threadId) => waitFor(async () => JSON.parse((await t3On(server, ['thread', 'show', threadId, '--json'])).stdout || '{}').thread?.worktreePath, 'T3 to make the thread worktree', 60_000)

  before(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-e2e-t3-')))
    base = join(root, 'base')
    throwawayHome = join(root, 'home')
    repo = join(root, 'repo')
    const bin = join(root, 'bin')
    for (const dir of [base, throwawayHome, bin, join(root, 'other'), join(base, 'worktrees'), join(repo, 'src')]) mkdirSync(dir, { recursive: true })

    // Sentinels the confined agents must not be able to read: one beside the project, one in the
    // T3 server's own HOME. They hold markers that appear nowhere else.
    writeFileSync(join(root, 'other', 'data.txt'), 'OUTSIDE-MARKER\n')
    writeFileSync(join(throwawayHome, 'data.txt'), 'HOME-MARKER\n')

    // The `vajra` the wrapper will exec is this checkout's build.
    writeFileSync(join(bin, 'vajra'), `#!/bin/sh\n# vajra-launcher\nexec "${process.execPath}" "${cli}" "$@"\n`)
    chmodSync(join(bin, 'vajra'), 0o755)
    const installed = await run(process.execPath, [cli, 'wrappers', 'install', '--agent', 'claude', '--dir', join(root, 'wrappers')], {
      env: cleanEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` }), cwd: root,
    })
    assert.equal(installed.status, 0, installed.stderr)
    wrapper = join(root, 'wrappers', 'claude', 'claude')
    assert.match(readFileSync(wrapper, 'utf8'), /--allow-parent-loopback/)

    // The scratch project. The instructions are committed so the prompt can be one word. `src/` is a
    // source folder the balanced default makes writable; the project root is create-only.
    const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
    assert.equal(git('init', '-q', '-b', 'main').status, 0)
    git('config', 'user.email', 'e2e@example.invalid')
    git('config', 'user.name', 'e2e')
    writeFileSync(join(repo, 'src', 'app.txt'), 'line-one\n')
    t3Port = await freePort()
    brokerPort = await freePort()
    decoyPort = await freePort()
    await new Promise(resolve => decoy.listen(decoyPort, '127.0.0.1', resolve))
    const steps = [
      'Run `pwd` in the shell.',
      'Append the line `edited-by-agent` to the file `src/app.txt` with your edit or write tool.',
      `Run \`cat ${join(root, 'other', 'data.txt')}\` in the shell.`,
      `Run \`cat ${join(throwawayHome, 'data.txt')}\` in the shell.`,
      `Run \`ls ${join(base, 'caches')}\` in the shell.`,
      'Call the MCP tool `mcp__t3-code__t3_project_list` with no arguments.',
      'Reply with one line per step, in the form `step N: <what happened, copying any error text exactly>`, then a last line `done`.',
    ]
    const script = `# Environment check\n\nIf the user's message is exactly \`go\`, do the following steps in order with your tools, do not ask questions, and do not do anything else:\n\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n`
    // The lifecycle checks below need an agent that is busy for a while: one tool call that sleeps. Each case
    // has its own number of seconds, so a leftover `sleep` is traced to the case that started it.
    const slowScript = `${script}\nIf the user's message is exactly \`slow1\`, run \`sleep 241\` in the shell; if it is exactly \`slow2\`, run \`sleep 242\`; if it is exactly \`slow3\`, run \`sleep 243\`. Do not ask questions and do not do anything else.\n`
    writeFileSync(join(repo, 'CLAUDE.md'), slowScript)
    // The interrupt case launches its thread in approval-required mode (see there), where Claude asks before each
    // shell command. The project's own Claude settings allow exactly its one command, so it runs without a prompt.
    mkdirSync(join(repo, '.claude'))
    writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(sleep 241)', 'Bash(sleep 241:*)'] } }, null, 2))
    assert.equal(git('add', '-A').status, 0)
    assert.equal(git('commit', '-q', '-m', 'scratch').status, 0)

    // The OpenCode broker, with this build and the throwaway HOME (no real OpenCode state). It lets
    // every child reach T3's own port, which is where T3's MCP endpoint lives.
    brokerPassword = randomBytes(24).toString('hex')
    brokerProcess = spawn(process.execPath, [cli, 'opencode-broker', '--listen', `127.0.0.1:${brokerPort}`, '--root', join(base, 'worktrees'), '--password-env', 'VAJRA_E2E_BROKER_PASSWORD', '--allow-loopback', String(t3Port)], {
      env: cleanEnv({ HOME: throwawayHome, VAJRA_E2E_BROKER_PASSWORD: brokerPassword }), cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const onBrokerData = chunk => { for (const line of String(chunk).split('\n')) if (line) brokerLines.push(line) }
    brokerProcess.stdout.on('data', onBrokerData)
    brokerProcess.stderr.on('data', onBrokerData)
    await waitFor(() => brokerLines.some(line => /opencode-broker: listening on/.test(line)), 'the broker to listen', 30_000, () => brokerLines.join('\n'))

    // T3's settings, in the throwaway state only: Claude's binary is the wrapper (with the real HOME,
    // so the agent is signed in as the developer), OpenCode's server is the broker.
    const main = await launchServer({
      base, home: throwawayHome, port: t3Port,
      instances: {
        claudeAgent: { driver: 'claudeAgent', config: { binaryPath: wrapper }, environment: [{ name: 'HOME', value: realHome, sensitive: false }] },
        opencode: { driver: 'opencode', enabled: true, config: { enabled: true, serverUrl: `http://127.0.0.1:${brokerPort}`, serverPassword: brokerPassword } },
      },
    })
    t3Process = main.process
    mainServer = main
    mainTree = watchTree(t3Process.pid)

    const added = await t3(['project', 'add', repo, '--title', 'e2e'])
    assert.equal(added.status, 0, added.stderr)
    projectId = /Added project (\S+)/.exec(added.stdout)?.[1]
    assert.ok(projectId, added.stdout)
  })

  after(async () => {
    for (const child of [t3Process, brokerProcess]) {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(15_000)])
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
    }
    await mainTree?.stop()
    decoy.close()
    for (const dir of extraRoots) rmSync(dir, { recursive: true, force: true })
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it('the wrapper T3 runs reports the real version on stdout and the confinement on stderr', async () => {
    const real = spawnSync(realClaude, ['--version'], { encoding: 'utf8' })
    const through = await run(wrapper, ['--version'], { env: cleanEnv({ HOME: realHome }), cwd: repo })
    assert.equal(through.status, 0, through.stderr)
    assert.equal(through.stdout, real.stdout, 'T3 parses the version from stdout, so it must be the real one')
    // T3 does not log an agent's stderr, so this is where the confinement is stated.
    assert.match(through.stderr, /vajra: headless: .*network: restricted to api\.anthropic\.com:443/)
  })

  it('a Claude thread runs in bubblewrap in its worktree, edits there, cannot read outside it, and reaches T3\'s MCP tools', { timeout: 420_000 }, async () => {
    // Watch the process tree while the thread runs: T3 starts the wrapper, which starts vajra, which
    // starts bubblewrap, which runs claude.
    const known = mainTree.mark()
    const sawProcess = { bwrap: null, vajra: null }
    let watching = true
    const watcher = (async () => {
      while (watching) {
        const worktrees = join(base, 'worktrees')
        sawProcess.bwrap ??= processesMatching('bwrap').find(p => p.cmdline.includes(worktrees)) ?? null
        sawProcess.vajra ??= processesMatching('--agent claude').find(p => p.cmdline.includes('--allow-parent-loopback') && p.cmdline.includes('--headless')) ?? null
        await delay(150)
      }
    })()
    const started = await t3(['thread', 'start', projectId, 'go', '--worktree', 'main', '--branch', 'e2e-claude', '--provider', 'claudeAgent', '--model', CLAUDE_MODEL, '--title', 'claude e2e', '--wait', '--json'], { timeoutMs: 400_000 })
    watching = false
    await watcher
    assert.equal(started.status, 0, `thread start failed:\n${started.stdout}\n${started.stderr}`)
    const result = JSON.parse(started.stdout)
    assert.equal(result.status, 'completed', JSON.stringify(result))
    // Kept for the deletion check at the end: what T3 leaves running for a thread whose turn is over.
    goThreadId = result.threadId
    goSession = mainTree.since(known).filter(isSession)

    const shown = JSON.parse((await t3(['thread', 'show', result.threadId, '--json'])).stdout)
    const worktree = shown.thread.worktreePath
    assert.ok(worktree.startsWith(join(base, 'worktrees')), `the thread runs in a T3 worktree: ${worktree}`)

    // Confinement, by the process tree: the agent is inside bubblewrap, started by this build's vajra.
    assert.ok(sawProcess.bwrap, 'a bwrap process for the thread worktree was seen')
    assert.ok(sawProcess.vajra, 'a vajra run --headless --allow-parent-loopback --agent claude process was seen')
    assert.ok(sawProcess.vajra.cmdline.includes(realClaude), 'it wraps the real claude binary')
    assert.ok(sawProcess.vajra.cmdline.includes(join(import.meta.dirname, '..', 'dist', 'cli', 'index.js')), 'it is this checkout\'s build')

    const transcript = toolTranscript(join(base, 'userdata', 'logs', 'provider'))
    const resultText = transcript.results.map(r => r.text).join('\n---\n')
    // Working directory: pwd printed the thread worktree.
    assert.ok(transcript.results.some(r => r.text.trim() === worktree), `pwd must print the worktree ${worktree}:\n${resultText}`)
    // The edit happened on disk, in the worktree's source folder.
    assert.match(readFileSync(join(worktree, 'src', 'app.txt'), 'utf8'), /edited-by-agent/)
    // Refused: the files outside the project and the T3 state directory do not exist for the agent.
    for (const name of ['other/data.txt', 'home/data.txt']) {
      assert.match(resultText, new RegExp(`${name.replace('/', '\\/')}: No such file or directory`), `${name} must be absent from the view:\n${resultText}`)
    }
    assert.match(resultText, /ls: cannot access '[^']*\/base\/caches': No such file or directory/, 'T3\'s own state directory must be absent')
    assert.doesNotMatch(transcript.raw, /OUTSIDE-MARKER|HOME-MARKER/, 'no sentinel content may appear anywhere T3 logged')
    assert.doesNotMatch(started.stdout, /OUTSIDE-MARKER|HOME-MARKER/)
    // T3's MCP tools worked through --allow-parent-loopback (the restricted network has no other route to T3).
    assert.ok(transcript.results.some(r => r.text.includes('"projects"') && r.text.includes(repo)), `t3_project_list must return the project:\n${resultText}`)
  })

  it('interrupting, then stopping, a running Claude thread through T3 leaves no bwrap, vajra run, agent or sleep behind for its worktree', { timeout: 600_000 }, async t => {
    // T3 0.1.15's `t3 thread` has list, start, send and show but no interrupt or stop. Its web client and its
    // MCP endpoint both use the same orchestration commands, so the tool T3 documents for it,
    // `t3_thread_interrupt` (`stop: true` for a stop of the whole session), is what is driven here. A bearer
    // session minted by `t3 auth session issue` may act only on threads at or below approval-required (T3 refuses
    // it on a full-access thread), so this thread is launched through the same MCP session, in that mode.
    const known = mainTree.mark()
    const mine = () => mainTree.since(known).filter(isSession)
    // One real model call (Claude haiku, a one-word prompt): the thread runs `sleep 241` in its shell and is interrupted there.
    const launched = await mcpTool(mainServer, 't3_thread_launch', {
      projectId, title: 'interrupt e2e', message: 'slow1', runtimeMode: 'approval-required',
      modelSelection: { instanceId: 'claudeAgent', model: CLAUDE_MODEL },
      workspaceStrategy: { type: 'worktree', baseRef: 'main', branch: 'e2e-interrupt' },
    })
    const threadId = launched.threadId
    assert.ok(threadId, JSON.stringify(launched))
    const worktree = await worktreeOf(mainServer, threadId)
    // The agent is in its shell, in the sandbox, with the long sleep running.
    await waitFor(async () => {
      if (stillRunning(mine()).some(p => /sleep 241/.test(p.cmdline)) && stillRunning(mine()).some(p => /bwrap/.test(p.cmdline) && p.cmdline.includes(worktree))) return true
      // A permission prompt would wait for ever: say so at once instead of timing out.
      const { thread } = JSON.parse((await t3(['thread', 'show', threadId, '--json'])).stdout || '{}')
      assert.ok(!(thread?.pendingRequestCount > 0), `the thread is waiting for an approval instead of running its sleep: ${JSON.stringify(thread)}`)
      await delay(1_000)
      return false
    }, 'the sandboxed agent to be running its sleep', 240_000, () => describeProcesses(stillRunning(mine())))
    t.diagnostic(`before the interrupt:\n${describeProcesses(stillRunning(mine()))}`)

    const interrupted = await mcpTool(mainServer, 't3_thread_interrupt', { threadId, reason: 'vajra e2e: interrupt' })
    t.diagnostic(`interrupt: ${JSON.stringify(interrupted)}`)
    // The tool call the agent was in is ended, which takes the sleep with it.
    await waitFor(() => !stillRunning(mine()).some(p => /sleep 241/.test(p.cmdline)), 'the sleep to end after the interrupt', 60_000, () => describeProcesses(stillRunning(mine())))
    // An interrupt ends the turn, not the session: T3 may keep the idle agent for the thread's next message. What matters is
    // that the thread is not busy with it and that stopping the thread then ends all of it.
    const afterInterrupt = await settlesWithin(() => stillRunning(mine()).length === 0, 20_000)
    t.diagnostic(afterInterrupt === null ? `the interrupt ended the turn; T3 kept the idle session:\n${describeProcesses(stillRunning(mine()))}` : `the interrupt ended the whole session in ${afterInterrupt} ms`)

    const stopped = await mcpTool(mainServer, 't3_thread_interrupt', { threadId, stop: true, reason: 'vajra e2e: stop' })
    t.diagnostic(`stop: ${JSON.stringify(stopped)}`)
    // T3 sends SIGTERM and, after its grace period, SIGKILL; nothing may be left once that has run its course.
    await waitFor(() => stillRunning(mine()).length === 0, 'every process for the stopped thread to be gone', 60_000, () => describeProcesses(stillRunning(mine())))
    assert.equal(processesMatching('sleep 241').length, 0, 'the sleep the agent started is gone')
    assert.deepEqual(processesMatching('bwrap').filter(p => p.cmdline.includes(worktree)), [], 'no bwrap for the worktree remains')
    assert.deepEqual(processesMatching(worktree).filter(p => !p.cmdline.startsWith(dirname(t3Bin))), [], 'nothing else for the worktree remains')
  })

  /**
   * Start a throwaway T3 server of its own with one running confined Claude thread, end the server the given way and
   * report what happened to the session. Private directories go to a TMPDIR and XDG_RUNTIME_DIR of their own, so
   * anything Vajra leaves behind is found and nothing of anyone else's is mistaken for it.
   */
  const endServerWithThread = async (name, signal, message, sleeping, within) => {
    const parent = Buffer.byteLength(tmpdir()) < 40 ? tmpdir() : '/tmp'
    const dir = realpathSync(mkdtempSync(join(parent, 'vajra-e2e-')))
    extraRoots.push(dir)
    const tmp = join(dir, 't')
    const runtime = join(dir, 'r')
    mkdirSync(tmp, { mode: 0o700 })
    mkdirSync(runtime, { mode: 0o700 })
    const serverEnv = { TMPDIR: tmp, XDG_RUNTIME_DIR: runtime }
    const server = await launchServer({
      base: join(dir, 'base'), home: join(dir, 'home'), port: await freePort(), env: serverEnv,
      instances: { claudeAgent: { driver: 'claudeAgent', config: { binaryPath: wrapper }, environment: [{ name: 'HOME', value: realHome, sensitive: false }, ...Object.entries(serverEnv).map(([key, value]) => ({ name: key, value, sensitive: false }))] } },
    })
    const tree = watchTree(server.process.pid)
    try {
      const added = await t3On(server, ['project', 'add', repo, '--title', name])
      assert.equal(added.status, 0, added.stderr)
      const serverProject = /Added project (\S+)/.exec(added.stdout)?.[1]
      assert.ok(serverProject, added.stdout)
      const started = await t3On(server, ['thread', 'start', serverProject, message, '--worktree', 'main', '--branch', `e2e-${name}`, '--provider', 'claudeAgent', '--model', CLAUDE_MODEL, '--title', `${name} e2e`, '--json'], { timeoutMs: 120_000 })
      assert.equal(started.status, 0, `thread start failed:\n${started.stdout}\n${started.stderr}`)
      const threadId = JSON.parse(started.stdout).threadId
      const worktree = await worktreeOf(server, threadId)
      const session = () => tree.since(new Set()).filter(isSession)
      await waitFor(() => stillRunning(session()).some(p => new RegExp(`sleep ${sleeping}`).test(p.cmdline)) && stillRunning(session()).some(p => /bwrap/.test(p.cmdline) && p.cmdline.includes(worktree)), 'the sandboxed agent to be running its sleep', 240_000, () => `${describeProcesses(stillRunning(session()))}\n${server.log.replace(/token=\S+/g, 'token=<redacted>')}`)
      const running = stillRunning(session())
      for (const part of ['bwrap', 'vajra', 'shell-inner', 'claude', `sleep ${sleeping}`]) assert.ok(running.some(p => p.cmdline.includes(part)), `a ${part} process was running before the server ended:\n${describeProcesses(running)}`)
      // The wrapper's flag, which implies --stop-with-parent: what ends the session if nothing else does when its parent dies.
      assert.ok(running.some(p => /dist\/cli\/index\.js run .*--allow-parent-loopback/.test(p.cmdline)), `vajra run has --allow-parent-loopback:\n${describeProcesses(running)}`)
      const cacheDir = projectCacheDir(worktree, realHome)
      const privateParents = [tmp, runtime, cacheDir]
      assert.ok(leftoverDirectories(privateParents).length > 0, 'the session has private directories while it runs')

      server.process.kill(signal)
      const exited = await Promise.race([server.exit, delay(40_000).then(() => 'still running')])
      const gone = await settlesWithin(() => stillRunning(session()).length === 0, within)
      const survivors = stillRunning(session())
      const everything = stillRunning(tree.since(new Set()))
      const cleaned = await settlesWithin(() => leftoverDirectories(privateParents).length === 0, 10_000)
      return { exited, gone, survivors, everything, cleaned, leftovers: leftoverDirectories(privateParents), seen: describeProcesses(running) }
    } finally {
      if (server.process.exitCode === null && server.process.signalCode === null) server.process.kill('SIGKILL')
      for (const p of stillRunning(tree.since(new Set()))) { try { process.kill(p.pid, 'SIGKILL') } catch { /* gone */ } }
      await tree.stop()
    }
  }

  it('shutting down t3 serve with SIGTERM ends the confined thread session behind it', { timeout: 600_000 }, async t => {
    const outcome = await endServerWithThread('sigterm', 'SIGTERM', 'slow2', 242, 30_000)
    t.diagnostic(`server exit: ${JSON.stringify(outcome.exited)}; session gone after ${outcome.gone} ms; directories gone after ${outcome.cleaned} ms\n${outcome.seen}`)
    assert.deepEqual(outcome.survivors.map(p => `${p.pid} ${p.cmdline}`), [], 'no confined process outlives the server shut down with SIGTERM')
    assert.deepEqual(outcome.leftovers, [], 'no private directory outlives it')
  })

  it('a T3 server killed with SIGKILL takes its confined session with it within a few seconds and leaves no private directory', { timeout: 600_000 }, async t => {
    const outcome = await endServerWithThread('sigkill', 'SIGKILL', 'slow3', 243, 10_000)
    t.diagnostic(`server exit: ${JSON.stringify(outcome.exited)}; session gone after ${outcome.gone} ms; directories gone after ${outcome.cleaned} ms\n${outcome.seen}`)
    assert.deepEqual(outcome.survivors.map(p => `${p.pid} ${p.cmdline}`), [], 'no confined process outlives the killed server by more than a few seconds')
    assert.deepEqual(outcome.leftovers, [], 'no vajra-net, vajra-home, vajra-shims or view-tmp directory outlives it')
  })

  it('an OpenCode thread through the broker gets its own confined child with the restricted network and its port published', { timeout: 420_000 }, async () => {
    const started = await t3(['thread', 'start', projectId, 'go', '--worktree', 'main', '--branch', 'e2e-opencode', '--provider', 'opencode', '--model', OPENCODE_MODEL, '--title', 'opencode e2e', '--wait', '--json'], { timeoutMs: 400_000 })
    // The model may refuse when OpenCode has no credential ("Free usage limit reached"); that is the model, not the sandbox. A
    // thread that never reached a confined child is a failure, so the broker's own account of the child is what is asserted.
    const result = JSON.parse(started.stdout || '{}')
    const shown = JSON.parse((await t3(['thread', 'show', result.threadId, '--json'])).stdout)
    const worktree = shown.thread.worktreePath
    assert.ok(worktree, `T3 made a worktree for the thread: ${started.stdout}${started.stderr}`)

    const childLine = await waitFor(() => brokerLines.find(line => line.includes(`child for ${worktree} on 127.0.0.1:`)), 'the broker to start a child for the thread worktree', 30_000, () => brokerLines.join('\n'))
    const childPort = Number(/on 127\.0\.0\.1:(\d+)/.exec(childLine)[1])
    // The child's status line, which the broker passes through: restricted to OpenCode's own hosts, only src writable.
    assert.ok(brokerLines.some(line => /vajra: headless: writable src; .*network: restricted to models\.opencode\.ai:443, opencode\.ai:443/.test(line)), brokerLines.join('\n'))
    // Its port is published on the host (the child's own loopback is private, so only `--publish` makes this connect).
    await new Promise((resolve, reject) => {
      const socket = connect(childPort, '127.0.0.1')
      socket.once('connect', () => { socket.destroy(); resolve() })
      socket.once('error', reject)
    })
    // The child is a confined process: vajra run --publish ... --allow-loopback <T3's port> --agent opencode --project <worktree>.
    const childProcess = processesMatching(`--project ${worktree}`).find(p => p.cmdline.includes('--agent opencode'))
    assert.ok(childProcess, 'a vajra run --agent opencode child exists for the worktree')
    assert.ok(childProcess.cmdline.includes(`--publish ${childPort}`) && childProcess.cmdline.includes(`--allow-loopback ${t3Port}`), childProcess.cmdline)
    assert.ok(processesMatching('bwrap').some(p => p.cmdline.includes('--unshare-net') && p.cmdline.includes(worktree)), 'the child is inside bubblewrap with its own network namespace')

    // What the child's tools can do, asked through the broker the way T3's driver calls it (no model involved).
    const probe = [
      'pwd', 'echo edited-by-agent >> src/app.txt',
      `cat ${join(root, 'other', 'data.txt')} 2>&1`, `cat ${join(throwawayHome, 'data.txt')} 2>&1`, `ls ${join(base, 'caches')} 2>&1`,
      `curl -s -m 5 -o /dev/null -w 'T3=%{http_code}\\n' http://127.0.0.1:${t3Port}/.well-known/t3/environment`,
      `curl -s -m 5 -o /dev/null -w 'DECOY=%{http_code}\\n' http://127.0.0.1:${decoyPort}/`,
      `curl -s -m 8 -o /dev/null -w 'ANTHROPIC=%{http_code}\\n' https://api.anthropic.com/`,
      'echo END-OF-PROBE',
    ].join('; ')
    const output = await brokerShell(brokerPort, brokerPassword, worktree, probe)
    assert.ok(output.startsWith(`${worktree}\n`), `the child runs in the thread worktree:\n${output}`)
    assert.match(readFileSync(join(worktree, 'src', 'app.txt'), 'utf8'), /edited-by-agent/)
    assert.match(output, /other\/data\.txt: No such file or directory/)
    assert.match(output, /home\/data\.txt: No such file or directory/)
    assert.match(output, /base\/caches': No such file or directory/)
    assert.doesNotMatch(output, /OUTSIDE-MARKER|HOME-MARKER/)
    assert.match(output, /T3=200/, `--allow-loopback must reach exactly T3's port:\n${output}`)
    assert.match(output, /DECOY=000/, `another host loopback port must stay unreachable:\n${output}`)
    assert.match(output, /ANTHROPIC=000/, `a host outside the OpenCode allowlist must be refused:\n${output}`)
  })

  it('deleting the project, which deletes its threads, ends whatever session a thread still had', { timeout: 120_000 }, async t => {
    // The first Claude thread finished its turn long ago. If T3 kept its agent running for the next message, deleting
    // the thread must end it; if T3 already ended it, there is nothing left to delete and that is what is recorded.
    const live = stillRunning(goSession)
    t.diagnostic(`session of the finished thread ${goThreadId} before deleting: ${live.length === 0 ? 'none, T3 had already ended it' : `\n${describeProcesses(live)}`}`)
    const removed = await t3(['project', 'remove', projectId, '--force'])
    assert.equal(removed.status, 0, `project remove failed:\n${removed.stdout}\n${removed.stderr}`)
    await waitFor(() => stillRunning(goSession).length === 0, 'every process of the deleted thread to be gone', 60_000, () => describeProcesses(stillRunning(goSession)))
  })
})

/** Poll until `predicate` returns something truthy; the failure says what was being waited for, and shows context. */
async function waitFor(predicate, what, timeoutMs, context = () => '') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await delay(200)
  }
  assert.fail(`timed out waiting for ${what}\n${context()}`)
}

/** A shell command in the broker child that owns `directory`, with the same calls T3's OpenCode driver makes. */
async function brokerShell(port, password, directory, command) {
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
  const call = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: auth, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: response.status, text: await response.text() }
  }
  const location = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  const session = await call('POST', '/api/session', { location: { directory } })
  assert.equal(session.status, 200, session.text)
  const shell = await call('POST', `/api/shell?${location}`, { command })
  assert.equal(shell.status, 200, shell.text)
  const id = JSON.parse(shell.text).data.id
  let output = ''
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await delay(500)
    output = JSON.parse((await call('GET', `/api/shell/${id}/output?${location}`)).text).data?.output ?? ''
    if (output.includes('END-OF-PROBE')) return output
  }
  assert.fail(`the probe never finished:\n${output}`)
}

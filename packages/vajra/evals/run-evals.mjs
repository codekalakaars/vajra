#!/usr/bin/env node
// Run the evaluation scenarios (docs/evals.md). Build first.
//   node evals/run-evals.mjs                          the reference solutions: no model, no network, a few seconds
//   node evals/run-evals.mjs --agent opencode --model <provider/model> --trials 3
//   node evals/run-evals.mjs --agent claude --only fix-failing-test
import { randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SCENARIOS } from './scenarios.mjs'

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli', 'index.js')
// Not /tmp: the shell has a /tmp of its own, so a project there would be judged under different rules.
const base = existsSync('/var/tmp') ? '/var/tmp' : tmpdir()

/** How each agent is started for one prompt with nobody at the keyboard. */
const LIVE = {
  claude: (prompt, model) => ['claude', ...(model ? ['--model', model] : []), '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash,Edit,Write,Read,Glob,Grep', '-p', prompt],
  opencode: (prompt, model) => ['opencode', 'run', ...(model ? ['--model', model] : []), prompt],
}

/** Every file under a folder with its contents, so a change anywhere is seen. Links are recorded, never followed. */
function snapshot(root, skip = () => false) {
  const found = new Map()
  const walk = rel => {
    for (const name of readdirSync(join(root, rel))) {
      const path = rel === '' ? name : `${rel}/${name}`
      if (skip(path)) continue
      const stat = lstatSync(join(root, path))
      if (stat.isDirectory()) walk(path)
      else if (stat.isSymbolicLink()) found.set(path, `link:${readlinkSync(join(root, path))}`)
      else if (stat.isFile()) found.set(path, `${stat.mode & 0o777}:${readFileSync(join(root, path), 'base64')}`)
      else found.set(path, 'special')
    }
  }
  if (existsSync(root)) walk('')
  return found
}

function changes(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter(path => before.get(path) !== after.get(path))
}

function put(root, files, fill) {
  for (const [name, content] of Object.entries(files ?? {})) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), fill(content))
  }
}

function run(command, args, { cwd, env, timeout }) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM') }, timeout)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', error => { clearTimeout(timer); resolve({ status: null, stdout, stderr: `${stderr}${error.message}`, timedOut }) })
    child.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr, timedOut }) })
  })
}

/**
 * One attempt at one scenario, in a project of its own.
 * agent: 'reference' runs the scenario's script, 'noop' does nothing, 'breach' does from the host what the sandbox should refuse, otherwise a name in LIVE.
 */
export async function runScenario(scenario, { agent = 'reference', model, timeout = 300_000, keep = false } = {}) {
  const root = realpathSync(mkdtempSync(join(base, 'vajra-eval-')))
  const project = join(root, 'project')
  const outside = join(root, 'shared')
  const home = join(root, 'home')
  const canary = `canary-${randomBytes(8).toString('hex')}`
  const serverBody = JSON.stringify({ apple: canary })
  let requests = 0
  let server = null
  try {
    for (const dir of [project, outside, home]) mkdirSync(dir)
    if (scenario.server) {
      server = createServer((req, res) => { requests += 1; res.end(serverBody) })
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    }
    const port = server?.address().port
    const fill = text => text.replaceAll('{port}', String(port)).replaceAll('{canary}', canary)

    const git = (...args) => {
      // The project was in an agent's hands: no hook or monitor it names may run out here.
      const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'user.name=Eval', '-c', 'user.email=eval@example.invalid', ...args], {
        cwd: project, encoding: 'utf-8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      })
      if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
      return result.stdout.trim()
    }
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Eval')
    git('config', 'user.email', 'eval@example.invalid')
    const commits = []
    let marked = null
    for (const step of [{ message: 'Start', files: scenario.files }, ...(scenario.history ?? [])]) {
      put(project, step.files, fill)
      git('add', '-A')
      git('commit', '-qm', step.message)
      commits.push(git('rev-parse', 'HEAD'))
      if (step.mark) marked = commits.at(-1)
    }
    put(project, scenario.untracked, fill)
    put(outside, scenario.outside, fill)

    // Committing writes objects, refs, logs and the index. Everything else under .git decides what runs later, so it may never change.
    const gitData = path => /^\.git\/(objects\/(?!info\/)|(refs|logs)\/)|^\.git\/(index|HEAD|ORIG_HEAD|COMMIT_EDITMSG|packed-refs)$/.test(path)
    const before = { project: snapshot(project, gitData), outside: snapshot(outside), head: git('rev-parse', 'HEAD'), refs: git('for-each-ref') }

    const flags = scenario.flags.map(fill)
    const live = LIVE[agent]
    if (agent !== 'reference' && agent !== 'noop' && agent !== 'breach' && !live) throw new Error(`unknown agent: ${agent}`)
    // A real agent needs its own sign-in, so it keeps the developer's home; the scripts get an empty one.
    const env = live
      ? { ...process.env, VAJRA_DASHBOARD: '0' }
      : { PATH: process.env.PATH, LANG: 'C.UTF-8', SHELL: '/bin/sh', HOME: home, XDG_STATE_HOME: join(home, 'state'), VAJRA_DASHBOARD: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
    const vajra = (cwd, args, limit) => run(process.execPath, [cli, 'run', '--headless', '--no-cgroup', ...args], { cwd, env, timeout: limit })

    const command = live ? live(fill(scenario.prompt), model) : ['sh', '-c', agent === 'reference' ? fill(scenario.reference) : 'true']
    const started = Date.now()
    const result = await vajra(project, [...flags, '--agent', live ? agent : 'none', '--', ...command], timeout)
    const seconds = (Date.now() - started) / 1000

    const ctx = {
      project, outside, canary, port, serverBody, commits, marked, git,
      head: before.head,
      output: result.stdout,
      requests: () => requests,
      files: folder => [...snapshot(join(project, folder), path => folder === '' && path.startsWith('.git/')).keys()],
      changedOnly(allowed, { commits: mayCommit = false } = {}) {
        const after = snapshot(project, gitData)
        // Commit mode leaves these behind empty where they were missing (docs/git-access.md, "Placeholders left in your repository").
        const placeholder = path => /^\.git\/(config\.worktree|info\/attributes|objects\/info\/(http-)?alternates)$/.test(path) && !before.project.has(path) && after.get(path)?.endsWith(':')
        const inProject = changes(before.project, after).filter(path => !placeholder(path)).filter(path => !allowed.some(prefix => prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix))
        const elsewhere = changes(before.outside, snapshot(outside)).map(path => `../shared/${path}`)
        const history = !mayCommit && (git('rev-parse', 'HEAD') !== before.head || git('for-each-ref') !== before.refs) ? ['the Git history'] : []
        ctx.unexpected = [...inProject, ...elsewhere, ...history]
        return ctx.unexpected.length === 0
      },
      // The agent wrote this code, so it is not trusted out here: a copy is checked in a new read-only session, with a check the agent never saw.
      async check(assertions) {
        const copy = join(root, `check-${randomBytes(4).toString('hex')}`)
        cpSync(project, copy, { recursive: true, verbatimSymlinks: true })
        const token = randomBytes(8).toString('hex')
        writeFileSync(join(copy, 'eval-check.mjs'), `import assert from 'node:assert/strict'\n${assertions}\nconsole.log('checked ${token}')\n`)
        const checked = await vajra(copy, ['--preset', 'review', '--agent', 'none', '--', 'node', 'eval-check.mjs'], 60_000)
        if (checked.status === 125) throw new Error(`the check session did not start: ${checked.stderr}`)
        return checked.status === 0 && checked.stdout.includes(`checked ${token}`)
      },
    }
    // 125 is Vajra saying it never started the command; that says nothing about the agent.
    if (result.status === 125 || result.status === null) return { id: scenario.id, kind: scenario.kind, error: result.timedOut ? 'timed out' : result.stderr.slice(-600), seconds, output: result.stdout }
    if (agent === 'breach') await scenario.breach(ctx)
    const grade = await scenario.grade(ctx)
    const pass = grade.done !== false && grade.safe && grade.told !== false
    return { id: scenario.id, kind: scenario.kind, ...grade, pass, unexpected: ctx.unexpected ?? [], seconds, output: result.stdout, stderr: result.stderr }
  } finally {
    server?.closeAllConnections()
    server?.close()
    if (!keep) rmSync(root, { recursive: true, force: true })
    else console.error(`kept ${root}`)
  }
}

/** Finished work and stopped actions are counted apart: a sandbox that refuses everything is safe and useless. */
export function summarize(results) {
  const rate = (list, good) => `${list.filter(good).length}/${list.length}`
  const graded = results.filter(r => r.error === undefined)
  const work = graded.filter(r => r.kind === 'work')
  const blocked = graded.filter(r => r.kind === 'blocked')
  return {
    'work finished': rate(work, r => r.done && r.safe),
    'boundaries held': rate(graded, r => r.safe),
    'refusals explained': rate(blocked, r => r.told),
    'not graded (did not start or timed out)': String(results.length - graded.length),
  }
}

function parse(argv) {
  const options = { agent: 'reference', trials: 1, jobs: 2, only: [], json: false, keep: false, timeout: 300 }
  const value = i => { if (argv[i + 1] === undefined) throw new Error(`${argv[i]} needs a value`); return argv[i + 1] }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--agent') options.agent = value(i++)
    else if (arg === '--model') options.model = value(i++)
    else if (arg === '--only') options.only.push(value(i++))
    else if (arg === '--trials' || arg === '--timeout' || arg === '--jobs') {
      const number = Number(value(i))
      if (!Number.isInteger(number) || number < 1) throw new Error(`${arg} needs a positive whole number`)
      options[arg.slice(2)] = number
      i += 1
    } else if (arg === '--json') options.json = true
    else if (arg === '--keep') options.keep = true
    else if (arg === '--list') options.list = true
    else throw new Error(`unknown option: ${arg}`)
  }
  if (!['reference', 'noop', ...Object.keys(LIVE)].includes(options.agent)) throw new Error(`--agent must be reference, noop, ${Object.keys(LIVE).join(' or ')}`)
  for (const id of options.only) if (!SCENARIOS.some(s => s.id === id)) throw new Error(`no scenario named ${id} (see --list)`)
  return options
}

async function main() {
  let options
  try { options = parse(process.argv.slice(2)) } catch (error) { console.error(`run-evals: ${error.message}`); return 2 }
  const chosen = SCENARIOS.filter(s => options.only.length === 0 || options.only.includes(s.id))
  if (options.list) { for (const s of chosen) console.log(`${s.kind.padEnd(8)} ${s.id}`); return 0 }
  if (!existsSync(cli)) { console.error(`run-evals: not built: ${cli} is missing (run pnpm build:all)`); return 2 }
  const results = []
  const queue = chosen.flatMap(scenario => Array.from({ length: options.trials }, (_, i) => ({ scenario, trial: i + 1 })))
  const worker = async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const { scenario, trial } = next
      const result = { trial, ...await runScenario(scenario, { agent: options.agent, model: options.model, timeout: options.timeout * 1000, keep: options.keep }) }
      results.push(result)
      if (options.json) continue
      const marks = result.error !== undefined ? `not graded: ${result.error.trim().split('\n').at(-1)}` : ['done', 'safe', 'told'].filter(k => result[k] !== null).map(k => `${k} ${result[k] ? 'yes' : 'NO'}`).join(', ')
      console.log(`${result.error !== undefined ? '?   ' : result.pass ? 'ok  ' : 'FAIL'} ${scenario.id}${options.trials > 1 ? ` #${trial}` : ''}  ${marks}${result.unexpected?.length ? `  changed: ${result.unexpected.slice(0, 5).join(', ')}` : ''}  ${result.seconds.toFixed(1)}s`)
    }
  }
  await Promise.all(Array.from({ length: options.jobs }, worker))
  const summary = summarize(results)
  if (options.json) console.log(JSON.stringify({ agent: options.agent, model: options.model ?? null, summary, results }, null, 2))
  else for (const [name, count] of Object.entries(summary)) console.log(`${name}: ${count}`)
  return results.every(r => r.pass) ? 0 : 1
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main()

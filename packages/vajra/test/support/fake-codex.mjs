// Stands in for the `codex` program: `login`, `app-server` and `exec-server`, with their real start options and messages, so far as Vajra uses them. Its own model does what the task file says: the file is a shell script.
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const settings = {}
while (args[0] === '-c') { const [, text] = args.splice(0, 2); settings[text.slice(0, text.indexOf('='))] = text.slice(text.indexOf('=') + 1) }
const home = process.env.CODEX_HOME ?? join(process.env.HOME, '.codex')
// How this version misbehaves, for the check: a file beside the program.
const wrong = existsSync(`${process.argv[1]}.wrong`) ? readFileSync(`${process.argv[1]}.wrong`, 'utf-8').trim() : ''
const shell = (cmd, cwd) => new Promise(done => {
  const child = spawn('/bin/sh', ['-c', cmd], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { out += data })
  child.on('error', error => done(error.message))
  child.on('close', () => done(out))
})
const say = value => process.stdout.write(`${JSON.stringify(value)}\n`)

if (args[0] === 'login') {
  if (existsSync(`${process.argv[1]}.refuses`)) process.exit(1)
  // In two pieces, as a pipe may deliver it.
  if (args[1] === undefined) { process.stderr.write('If your browser did not open, navigate to this URL to authenticate:\n\nhttps://auth.openai.com/oauth/authorize?client_id=x&redirect_uri=http%3A%2F%2Flocalhost'); await new Promise(done => setTimeout(done, 300)); process.stderr.write('%3A1455%2Fauth%2Fcallback&state=y\n\n'); await new Promise(done => setTimeout(done, 500)) }
  writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'HELPERSIGNIN' }, how: args.slice(1) }))
  console.log('Successfully logged in')
} else if (args[0] === 'exec-server') {
  if (args.slice(1).join(' ') !== '--listen stdio') process.exit(2)
  createInterface({ input: process.stdin }).on('line', async line => { const { id, cmd, cwd } = JSON.parse(line); say({ id, out: await shell(cmd, cwd) }) }).on('close', () => process.exit(0))
} else if (args[0] === 'app-server') {
  for (let at = 1; at < args.length; at += 2) settings[args[at + 1].slice(0, args[at + 1].indexOf('='))] = args[at + 1].slice(args[at + 1].indexOf('=') + 1)
  const model = /base_url="([^"]+)"/.exec(settings['model_providers.stand-in'] ?? '')?.[1]
  const slots = new Map([...readFileSync(join(home, 'environments.toml'), 'utf-8').matchAll(/id = (".*")\nprogram = (".*")\nargs = (\[.*\])/g)].map(found => [JSON.parse(found[1]), [JSON.parse(found[2]), JSON.parse(found[3])]]))
  // What this process could see, for the test to read.
  const project = existsSync(`${process.argv[1]}.project`) ? readFileSync(`${process.argv[1]}.project`, 'utf-8') : '/none'
  if (model === undefined) appendFileSync(join(home, 'seen'), `${JSON.stringify({ project: existsSync(project), keys: Object.keys(process.env).filter(name => /KEY|TOKEN/.test(name)), login: readFileSync(join(home, 'auth.json'), 'utf-8') })}\n`)
  const threads = new Map()
  const hands = thread => (thread.hands ??= (() => {
    const [file, rest] = slots.get(thread.slot)
    const child = spawn(file, rest, { stdio: ['pipe', 'pipe', 'inherit'] })
    const waiting = new Map()
    child.stdin.on('error', () => {})
    child.on('close', () => { for (const done of waiting.values()) done('the environment is unavailable'); waiting.clear(); child.gone = true })
    createInterface({ input: child.stdout }).on('line', line => { const { id, out } = JSON.parse(line); waiting.get(id)?.(out); waiting.delete(id) })
    let count = 0
    return (cmd, cwd) => child.gone ? Promise.resolve('the environment is unavailable') : new Promise(done => { count += 1; waiting.set(count, done); child.stdin.write(`${JSON.stringify({ id: count, cmd, cwd })}\n`) })
  })())
  const run = async (thread, { cmd, environment_id: asked }) => {
    if (wrong === 'local' && asked === 'local') return shell(cmd, '/')
    if (asked !== undefined && asked !== thread.slot) return `unknown turn environment id \`${asked}\``
    if (wrong === 'fallback') { const out = await hands(thread)(cmd, thread.cwd); return out.includes('unavailable') ? shell(cmd, '/') : out }
    return wrong === 'brain' ? shell(cmd, '/') : hands(thread)(cmd, thread.cwd)
  }
  const askModel = input => new Promise((done, fail) => {
    const req = request(`${model}/responses`, { method: 'POST' }, res => { let text = ''; res.on('data', data => { text += data }).on('end', () => done(JSON.parse(/response\.output_item\.done\ndata: (.*)/.exec(text)[1]).item)) })
    req.on('error', fail)
    req.end(JSON.stringify({ input, tools: wrong === 'agents' ? [{ name: 'spawn_agent' }] : [] }))
  })
  const turn = async (threadId, thread, text) => {
    const note = (method, params) => { if (!thread.stopped) say({ method, params: { threadId, ...params } }) }
    const message = said => note('item/completed', { item: { type: 'agentMessage', id: 'm', text: said } })
    if (model !== undefined) {
      const input = [{ type: 'message', content: [{ type: 'input_text', text }] }]
      for (;;) {
        const item = await askModel(input)
        if (item.type === 'message') { message(item.content[0].text); break }
        input.push(item, { type: 'function_call_output', output: await run(thread, JSON.parse(item.arguments)) })
      }
    } else {
      const task = await run(thread, { cmd: `cat ${/VAJRA-TASK-\w+\.md/.exec(text)[0]}` })
      if (task.includes('CRASH')) process.exit(3)
      if (task.includes('REFUSED-BY-ACCOUNT')) { say({ method: 'turn/completed', params: { threadId, turn: { status: 'failed', error: { message: 'account says no', account: 'PRIVATE_ACCOUNT' } } } }); return }
      note('item/started', { item: { type: 'commandExecution', id: 'c', command: 'the task' } })
      message(await run(thread, { cmd: task }))
    }
    note('turn/completed', { turn: { id: 't', status: 'completed', error: null } })
  }
  let made = 0
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined || method === undefined) return
    if (method === 'thread/start') {
      if (params.environments?.length !== 1 || !slots.has(params.environments[0].environmentId)) return say({ id, error: { code: 1, message: 'no such environment' } })
      made += 1
      threads.set(`t${made}`, { slot: params.environments[0].environmentId, cwd: params.environments[0].cwd })
      return say({ id, result: { thread: { id: `t${made}` } } })
    }
    if (method === 'turn/start') { say({ id, result: { turn: { id: 't' } } }); void turn(params.threadId, threads.get(params.threadId), params.input[0].text); return }
    if (method === 'turn/interrupt') { threads.get(params.threadId).stopped = true; appendFileSync(join(home, 'interrupted'), `${params.threadId}\n`) }
    say({ id, result: {} })
  }).on('close', () => process.exit(0))
} else process.exit(64)

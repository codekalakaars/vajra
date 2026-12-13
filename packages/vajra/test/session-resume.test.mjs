import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const { agentOf, findAgent, quote, readCapturedOpencodeSessionId, rebuildResumeCommand, resumeCommand, startWith, validOpencodeSessionId } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'session', 'resume.js')).href)

const SES_A = 'ses_d929a2d56ffe3BS9YZSsbypoAF'
const SES_B = 'ses_0123456789abcdefABCDEF01'

test('each agent resumes with its own option', () => {
  assert.deepEqual(resumeCommand('claude'), ['claude', '--continue'])
  assert.deepEqual(resumeCommand('codex'), ['codex', 'resume', '--last'])
})

test('opencode resumes the exact session it was in, and never the newest conversation in the project', () => {
  assert.deepEqual(resumeCommand('opencode'), ['opencode', '--standalone'], 'with no known conversation it opens plainly, not with --continue, always with its own private server')
  assert.deepEqual(resumeCommand('opencode', SES_A), ['opencode', '--standalone', '-s', SES_A])
  assert.deepEqual(resumeCommand('opencode', 'ses_x; rm -rf ~'), ['opencode', '--standalone'], 'a hostile value is refused, never passed through')
})

test('a claude restart keeps its model and permission mode, and does not re-send its prompt', () => {
  const rebuilt = rebuildResumeCommand('claude', ['/usr/bin/claude', '--model', 'x', '--permission-mode', 'plan', '-p', 'do it'])
  assert.deepEqual(rebuilt.command, ['claude', '--model', 'x', '--permission-mode', 'plan', '--continue'])
  assert.deepEqual(rebuilt.dropped, [])
  assert.deepEqual(rebuilt.secretDropped, [])
  assert.deepEqual(
    rebuildResumeCommand('claude', ['claude', '--resume', 'abc-123', '--model', 'y', 'hello world']).command,
    ['claude', '--model', 'y', '--continue'],
  )
  assert.deepEqual(
    rebuildResumeCommand('claude', ['claude', '--model=x', '--add-dir', '/a', '/b', '--', 'do it']).command,
    ['claude', '--model=x', '--add-dir', '/a', '/b', '--continue'],
  )
})

test('codex and opencode restarts keep their options behind their own resume option', () => {
  assert.deepEqual(
    rebuildResumeCommand('codex', ['codex', '--model', 'x', '--ask-for-approval', 'never', 'do it']).command,
    ['codex', 'resume', '--model', 'x', '--ask-for-approval', 'never', '--last'],
  )
  assert.deepEqual(
    rebuildResumeCommand('codex', ['codex', 'resume', 'abc123', '--model', 'x', '--last']).command,
    ['codex', 'resume', '--model', 'x', '--last'],
  )
  assert.deepEqual(
    rebuildResumeCommand('codex', ['codex', '-m', 'x', '-a', 'never', 'prompt']).command,
    ['codex', 'resume', '-m', 'x', '-a', 'never', '--last'],
  )
  assert.deepEqual(
    rebuildResumeCommand('opencode', ['opencode', '--model', 'x', '--auto', '-p', 'do it']).command,
    ['opencode', '--model', 'x', '--auto', '--standalone'],
    'with no session known, kept options are carried over behind --standalone and no continue selector is added',
  )
  assert.deepEqual(
    rebuildResumeCommand('opencode', ['opencode', '--standalone', '--model', 'x', '--server', 'http://127.0.0.1:9']).command,
    ['opencode', '--model', 'x', '--standalone'],
    'a named outside server is never carried over, and --standalone is not duplicated',
  )
})

test('an opencode restart names the session from its closing lines over the launch -s, and the launch -s over nothing', () => {
  // The person switched conversations inside OpenCode: the id printed as it closed is the one to reopen, not the launch's.
  assert.deepEqual(
    rebuildResumeCommand('opencode', ['opencode', '-s', SES_A, '--continue'], { capturedSessionId: SES_B }).command,
    ['opencode', '--standalone', '-s', SES_B],
  )
  // A newer conversation elsewhere in the project is irrelevant: only the two sources above are consulted.
  assert.deepEqual(
    rebuildResumeCommand('opencode', ['opencode', '-s', SES_A]).command,
    ['opencode', '--standalone', '-s', SES_A],
  )
  assert.deepEqual(
    rebuildResumeCommand('opencode', ['opencode', `--session=${SES_A}`]).command,
    ['opencode', '--standalone', '-s', SES_A],
  )
  assert.deepEqual(
    rebuildResumeCommand('opencode', ['opencode', `-s${SES_A}`]).command,
    ['opencode', '--standalone', '-s', SES_A],
  )
  assert.deepEqual(
    rebuildResumeCommand('opencode', ['python3', '/tmp/vajra-shims/opencode', '-s', SES_A]).command,
    ['opencode', '--standalone', '-s', SES_A],
    'the launcher relay process rebuilds from the arguments it was given',
  )
  const plain = rebuildResumeCommand('opencode', ['opencode', '--model', 'x'])
  assert.deepEqual(plain.command, ['opencode', '--model', 'x', '--standalone'])
  assert.match(plain.sessionNote ?? '', /could not be identified/, 'nothing captured and no launch -s: the caller is told to say so')
  assert.equal(rebuildResumeCommand('opencode', ['opencode', '-s', SES_A], { capturedSessionId: SES_B }).sessionNote, undefined)
})

test('a hostile or look-alike opencode session id is refused wherever it came from', () => {
  for (const bad of ['ses_x', 'ses_', 'ses-0123456789abcdef', 'SES_0123456789abcdef', '-ses_0123456789abcdef', 'ses_0123 456789', 'ses_0123456789abcdef;rm', 'ses_0123456789abcdef\nopencode', 'x'.repeat(80), '', 'ses_0123456789abcdef!', 42, null, undefined]) {
    assert.equal(validOpencodeSessionId(bad), null, JSON.stringify(bad))
  }
  assert.equal(validOpencodeSessionId(SES_A), SES_A)
  assert.equal(validOpencodeSessionId(`  ${SES_A}\n`), SES_A, 'the relay file ends its line; surrounding whitespace is not part of the id')
  // A refused captured id falls back to the launch selector, then to plainly, never to the refused text.
  assert.deepEqual(
    rebuildResumeCommand('opencode', ['opencode', '-s', SES_A], { capturedSessionId: 'ses_ok-but-no; rm -rf ~' }).command,
    ['opencode', '--standalone', '-s', SES_A],
  )
  assert.deepEqual(
    rebuildResumeCommand('opencode', ['opencode'], { capturedSessionId: '$(rm -rf ~)' }).command,
    ['opencode', '--standalone'],
  )
  // A launch selector that is malformed, missing, doubled, or behind --fork names no reusable conversation.
  for (const argv of [
    ['opencode', '-s', 'not-a-session'],
    ['opencode', '--session'],
    ['opencode', '-s', SES_A, '-s', SES_B],
    ['opencode', '-s', SES_A, '--fork'],
  ]) {
    const rebuilt = rebuildResumeCommand('opencode', argv)
    assert.deepEqual(rebuilt.command, ['opencode', '--standalone'], argv.join(' '))
    assert.match(rebuilt.sessionNote ?? '', /could not be identified/, argv.join(' '))
  }
})

test('the captured id file is read whole or not at all: two words or a shell fragment in it are refused', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-capture-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'vajra-opencode-session-id')
  const write = text => writeFileSync(file, text)
  write(`${SES_A}\n`)
  assert.equal(readCapturedOpencodeSessionId(file), SES_A)
  for (const text of [`${SES_A} ${SES_B}\n`, `${SES_A}; rm -rf ~\n`, 'opencode -s ' + SES_A + '\n', 'x'.repeat(600), '']) {
    write(text)
    assert.equal(readCapturedOpencodeSessionId(file), null, JSON.stringify(text.slice(0, 40)))
  }
  assert.equal(readCapturedOpencodeSessionId(join(dir, 'missing')), null)
  assert.equal(readCapturedOpencodeSessionId(undefined), null)
})

test('an unknown flag is dropped and named, and a token-looking flag is dropped without its value anywhere', () => {
  const rebuilt = rebuildResumeCommand('claude', ['claude', '--model', 'x', '--bogus-flag', 'zz', '--api-key', 'SECRETVALUE123', '--token=SECRETVALUE456'])
  assert.deepEqual(rebuilt.command, ['claude', '--model', 'x', '--continue'])
  assert.deepEqual(rebuilt.dropped, ['--bogus-flag'])
  assert.deepEqual(rebuilt.secretDropped, ['--api-key', '--token'])
  assert.doesNotMatch(JSON.stringify(rebuilt), /SECRETVALUE/, 'no dropped value may appear in the result that the restart line prints from')
  const settings = rebuildResumeCommand('claude', ['claude', '--settings', '{"apiKey":"SECRETVALUE789"}'])
  assert.deepEqual(settings.command, ['claude', '--continue'])
  assert.deepEqual(settings.secretDropped, ['--settings'])
  assert.doesNotMatch(JSON.stringify(settings), /SECRETVALUE/)
  const config = rebuildResumeCommand('codex', ['codex', '-c', 'api_key=SECRETVALUE000', '--model', 'x'])
  assert.deepEqual(config.command, ['codex', 'resume', '--model', 'x', '--last'])
  assert.deepEqual(config.secretDropped, ['-c'])
  assert.doesNotMatch(JSON.stringify(config), /SECRETVALUE/)
})

test("vajra's own injected notice is not carried over, but a person's own system prompt is", () => {
  const claude = rebuildResumeCommand('claude', ['claude', '--append-system-prompt', 'VAJRA SANDBOX NOTICE\nold rules', '--model', 'x', '--append-system-prompt', 'be nice'])
  assert.deepEqual(claude.command, ['claude', '--model', 'x', '--append-system-prompt', 'be nice', '--continue'])
  assert.deepEqual(claude.dropped, [])
  const codex = rebuildResumeCommand('codex', ['codex', '-c', 'developer_instructions="VAJRA SANDBOX NOTICE old rules"', '--model', 'x'])
  assert.deepEqual(codex.command, ['codex', 'resume', '--model', 'x', '--last'])
  assert.deepEqual(codex.dropped, [])
})

test('a launcher argv and an inexact argv rebuild to the right restart', () => {
  assert.deepEqual(
    rebuildResumeCommand('claude', ['node', '/usr/lib/node_modules/claude.js', '--model', 'x']).command,
    ['claude', '--model', 'x', '--continue'],
  )
  assert.deepEqual(
    rebuildResumeCommand('claude', ['/bin/bash', '/home/a/.local/bin/claude', '--model', 'x']).command,
    ['claude', '--model', 'x', '--continue'],
  )
  assert.deepEqual(
    rebuildResumeCommand('claude', ['claude', '--model', 'x'], { exact: false }).command,
    ['claude', '--continue'],
  )
  assert.deepEqual(rebuildResumeCommand('claude', []).command, ['claude', '--continue'])
})

test('an agent is recognised by its program name, or by the script a runtime was given', () => {
  assert.equal(agentOf(['/home/a/.local/bin/claude', '--model', 'x']), 'claude')
  assert.equal(agentOf(['opencode']), 'opencode')
  assert.equal(agentOf(['pi']), null, 'pi is not a known agent, so it is not resumed as one')
  assert.equal(agentOf(['node', '/usr/lib/node_modules/@openai/codex/bin/codex.js', 'x']), 'codex')
  assert.equal(agentOf(['bun', '/x/opencode.mjs']), 'opencode')
  assert.equal(agentOf(['/bin/bash', '/home/a/.local/bin/claude', '--continue']), 'claude')
  assert.equal(agentOf(['/home/a/.local/bin/agy', 'acp']), null, 'agy is not a known agent, so it is not resumed as one')
  assert.equal(agentOf(['antigravity']), null)
  assert.equal(agentOf(['bash']), null)
  assert.equal(agentOf(['node', 'build.js']), null)
  assert.equal(agentOf([]), null)
})

test('words are quoted so a resume command cannot be changed by what is in them', () => {
  assert.equal(quote('plain'), "'plain'")
  assert.equal(quote("it's"), `'it'\\''s'`)
  assert.equal(quote('$(rm -rf ~)'), "'$(rm -rf ~)'")
})

test('a shell is told to run the agent and then stay, and an unknown shell is not told anything', () => {
  const args = startWith('/bin/bash', ['--noprofile', '--norc'], ['claude', '--continue'])
  assert.deepEqual(args.slice(0, 4), ['--noprofile', '--norc', '-i', '-c'])
  assert.equal(args[4], "'claude' '--continue'; exec '/bin/bash' '--noprofile' '--norc' '-i'")
  assert.equal(startWith('/usr/bin/fish', [], ['claude']), null)
})

function agentScript(dir, name) {
  const file = join(dir, `${name}.js`)
  writeFileSync(file, 'setTimeout(() => {}, 30000)\n')
  return `${quoteArg(process.execPath)} ${quoteArg(file)}`
}

function quoteArg(word) {
  return `'${word.replace(/'/g, `'\\''`)}'`
}

async function waitForAgent(rootPid, name, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  let found = null
  while (Date.now() < deadline) {
    found = findAgent(rootPid)
    if (found?.name === name) return found
    await delay(50)
  }
  assert.fail(`timed out after ${timeoutMs}ms waiting for agent ${name} under pid ${rootPid}; findAgent reports ${JSON.stringify(found)}`)
}

test('the agent running under a process is found in the real process tree, and nothing else', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-resume-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const parent = spawn('sh', ['-c', `${agentScript(dir, 'claude')} & wait`], { stdio: 'ignore' })
  t.after(() => parent.kill('SIGKILL'))
  const found = await waitForAgent(parent.pid, 'claude')
  assert.notEqual(found.pid, parent.pid)
  assert.deepEqual(found.argv, [process.execPath, join(dir, 'claude.js')])
  assert.equal(found.argvExact, true)
  process.kill(found.pid, 'SIGKILL')
  const idle = spawn('sh', ['-c', 'exec sleep 30'], { stdio: 'ignore' })
  t.after(() => idle.kill('SIGKILL'))
  {
    const deadline = Date.now() + 10000
    let cmdline = ''
    while (Date.now() < deadline) {
      try { cmdline = readFileSync(`/proc/${idle.pid}/cmdline`, 'utf-8') } catch { cmdline = '' }
      if (cmdline.includes('sleep')) break
      await delay(50)
    }
    assert.ok(cmdline.includes('sleep'), `the idle process never became sleep; cmdline: ${JSON.stringify(cmdline)}`)
  }
  assert.equal(findAgent(idle.pid), null, 'a shell with no agent below it has none to resume')
})

test('the agent can be the confined main process itself, as vajra run starts it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-resume-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'claude.js')
  writeFileSync(file, 'setTimeout(() => {}, 30000)\n')
  const direct = spawn(process.execPath, [file], { stdio: 'ignore' })
  t.after(() => direct.kill('SIGKILL'))
  const found = await waitForAgent(direct.pid, 'claude')
  assert.equal(found.pid, direct.pid, 'the root process is the agent, not only a descendant of a shell')
  process.kill(direct.pid, 'SIGKILL')
})

test('with two agents below, the newest is chosen when none is in the terminal foreground', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-resume-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const parent = spawn('sh', ['-c', `${agentScript(dir, 'claude')} & sleep 0.3; ${agentScript(dir, 'opencode')} & wait`], { stdio: 'ignore' })
  t.after(() => parent.kill('SIGKILL'))
  const found = await waitForAgent(parent.pid, 'opencode')
  assert.equal(found.name, 'opencode')
  spawn('pkill', ['-KILL', '-P', String(parent.pid)])
})

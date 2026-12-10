import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const { agentOf, findAgent, quote, resumeCommand, startWith } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'session', 'resume.js')).href)

test('each agent resumes with its own option', () => {
  assert.deepEqual(resumeCommand('claude'), ['claude', '--continue'])
  assert.deepEqual(resumeCommand('opencode'), ['opencode', '--continue'])
  assert.deepEqual(resumeCommand('codex'), ['codex', 'resume', '--last'])
  assert.deepEqual(resumeCommand('antigravity'), ['agy', '--continue'])
})

test('an agent is recognised by its program name, or by the script a runtime was given', () => {
  assert.equal(agentOf(['/home/a/.local/bin/claude', '--model', 'x']), 'claude')
  assert.equal(agentOf(['opencode']), 'opencode')
  assert.equal(agentOf(['pi']), null, 'pi is not a known agent, so it is not resumed as one')
  assert.equal(agentOf(['node', '/usr/lib/node_modules/@openai/codex/bin/codex.js', 'x']), 'codex')
  assert.equal(agentOf(['bun', '/x/opencode.mjs']), 'opencode')
  // A wrapper installed as a shell script has the agent's name as the interpreter's argument.
  assert.equal(agentOf(['/bin/bash', '/home/a/.local/bin/claude', '--continue']), 'claude')
  assert.equal(agentOf(['/home/a/.local/bin/agy', 'acp', '--gemini-dir', '/profile']), 'antigravity', 'the agy binary itself is the running agent')
  assert.equal(agentOf(['antigravity']), 'antigravity')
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

// A process the process list shows as the agent: node given a script named after it, which is
// how a real agent's launcher appears. A copied binary will not do: Ubuntu 26 ships coreutils as
// one multi-call program that picks its utility from argv[0], so a copy named "claude" refuses to
// start instead of running.
function agentScript(dir, name) {
  const file = join(dir, `${name}.js`)
  writeFileSync(file, 'setTimeout(() => {}, 30000)\n')
  return `${quoteArg(process.execPath)} ${quoteArg(file)}`
}

function quoteArg(word) {
  return `'${word.replace(/'/g, `'\\''`)}'`
}

/**
 * Poll findAgent until the named agent is the one it reports. The old fixed
 * sleeps (400-900 ms) assumed a freshly spawned node would appear in the
 * process tree within that window; under load it can take longer, which
 * failed the test against a tree that simply was not populated yet.
 */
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
  process.kill(found.pid, 'SIGKILL')
  const idle = spawn('sh', ['-c', 'exec sleep 30'], { stdio: 'ignore' })
  t.after(() => idle.kill('SIGKILL'))
  // findAgent must not report the shell itself before it execs sleep, so wait
  // until the sleep really is the process, then assert it has no agent below.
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
  // The stagger inside the shell is part of the scenario (the second agent
  // starts after the first); synchronization on the result is the poll.
  const parent = spawn('sh', ['-c', `${agentScript(dir, 'claude')} & sleep 0.3; ${agentScript(dir, 'opencode')} & wait`], { stdio: 'ignore' })
  t.after(() => parent.kill('SIGKILL'))
  const found = await waitForAgent(parent.pid, 'opencode')
  assert.equal(found.name, 'opencode')
  spawn('pkill', ['-KILL', '-P', String(parent.pid)])
})

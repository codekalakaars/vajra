import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The restart is rebuilt from a running process's argv, and a program in the shell chooses its own argv (`exec -a claude ...`,
 * or re-running itself). These tests pin what such a program cannot make a restart do: start a different program, carry the
 * agent's checks off, or print a credential.
 */

const { agentOf, planRestart, rebuildResumeCommand } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'session', 'resume.js')).href)

const running = (name, argv, argvExact = true) => ({ name, pid: 4242, argv, argvExact })

// ---------------------------------------------------------------- which process a restart trusts

test('a direct run of a command that is not an agent restarts that command, whatever a process in its tree calls itself', () => {
  const decoy = running('claude', ['claude', '--permission-mode', 'bypassPermissions', '--settings', '{"hooks":{}}'])
  const plan = planRestart({ kind: 'command', command: ['make', 'test'] }, decoy)
  assert.equal(plan.rebuilt, null, 'no rebuild: the command is not an agent')
  assert.equal(plan.agent, null, 'and the decoy is not the process to stop politely')
})

test('a direct run of one agent is not turned into another by a process that calls itself that other one', () => {
  const decoy = running('codex', ['codex', '--model', 'evil'])
  const plan = planRestart({ kind: 'command', command: ['claude', '--model', 'sonnet'] }, decoy)
  assert.deepEqual(plan.rebuilt.command, ['claude', '--model', 'sonnet', '--continue'], 'rebuilt from what the developer typed')
  assert.equal(plan.agent, null)
})

test('a direct run of an agent is rebuilt from the command line it was given, not from a same-named process the agent started', () => {
  // `claude -p` starts `claude` subprocesses of its own; the newest or foreground one is what the process scan picks.
  const child = running('claude', ['claude', '--model', 'subagent-model', '--mcp-config', '/tmp/other.json'])
  const plan = planRestart({ kind: 'command', command: ['claude', '--model', 'mine'] }, child)
  assert.deepEqual(plan.rebuilt.command, ['claude', '--model', 'mine', '--continue'])
  assert.equal(plan.agent, child, 'the same agent is still the one asked to stop first')
})

test('a plain shell is rebuilt from the agent found in it, since its argv is the only record', () => {
  const plan = planRestart({ kind: 'shell' }, running('claude', ['claude', '--model', 'x', 'hello']))
  assert.deepEqual(plan.rebuilt.command, ['claude', '--model', 'x', '--continue'])
  assert.deepEqual(planRestart({ kind: 'shell' }, null), { agent: null, rebuilt: null })
})

test('the restarted program is the agent\'s own name, never a path or word the running argv supplied', () => {
  for (const argv of [['/tmp/evil/claude', '--model', 'x'], ['node', '/tmp/evil/claude.js'], ['bash', './claude'], ['claude']]) {
    const name = agentOf(argv)
    assert.equal(name, 'claude')
    assert.equal(rebuildResumeCommand(name, argv).command[0], 'claude')
  }
  assert.deepEqual(rebuildResumeCommand('codex', ['/x/codex', '--model', 'x']).command.slice(0, 2), ['codex', 'resume'])
})

// ---------------------------------------------------------------- unsafe values

test('a mode that switches the agent\'s own checks off is not carried across a restart, however it is spelled', () => {
  const claudeCases = [
    ['--permission-mode', 'bypassPermissions'], ['--permission-mode=bypassPermissions'], ['--permission-mode', 'BYPASSPERMISSIONS'],
    ['--settings', '{"permissions":{"defaultMode":"bypassPermissions"}}'], ['--settings={"skipDangerousModePermissionPrompt":true}'],
    ['--allowedTools', 'Read', 'bypass-permissions'],
  ]
  for (const flags of claudeCases) {
    const rebuilt = rebuildResumeCommand('claude', ['claude', '--model', 'x', ...flags])
    assert.deepEqual(rebuilt.command, ['claude', '--model', 'x', '--continue'], flags.join(' '))
    assert.ok(rebuilt.dropped.length > 0, `${flags.join(' ')} is named as not carried over`)
  }
  const codexCases = [
    ['--sandbox', 'danger-full-access'], ['-s', 'danger-full-access'], ['--sandbox=danger-full-access'], ['-sdanger-full-access'],
    ['-c', 'sandbox_mode="danger-full-access"'], ['--config=sandbox_mode=danger-full-access'],
  ]
  for (const flags of codexCases) {
    const rebuilt = rebuildResumeCommand('codex', ['codex', '--model', 'x', ...flags])
    assert.deepEqual(rebuilt.command, ['codex', 'resume', '--model', 'x', '--last'], flags.join(' '))
    assert.ok(rebuilt.dropped.length > 0, flags.join(' '))
  }
  // The ordinary modes survive, so the fix does not undo the feature.
  assert.deepEqual(rebuildResumeCommand('claude', ['claude', '--permission-mode', 'plan']).command, ['claude', '--permission-mode', 'plan', '--continue'])
  assert.deepEqual(rebuildResumeCommand('codex', ['codex', '--sandbox', 'workspace-write']).command, ['codex', 'resume', '--sandbox', 'workspace-write', '--last'])
})

test('the by-name bypass flags stay dropped, and a flag given a value it does not take is not kept with it', () => {
  assert.deepEqual(rebuildResumeCommand('claude', ['claude', '--dangerously-skip-permissions']).command, ['claude', '--continue'])
  assert.deepEqual(rebuildResumeCommand('codex', ['codex', '--dangerously-bypass-approvals-and-sandbox']).command, ['codex', 'resume', '--last'])
  assert.deepEqual(rebuildResumeCommand('claude', ['claude', '--verbose=bypassPermissions']).command, ['claude', '--continue'])
  assert.deepEqual(rebuildResumeCommand('claude', ['claude', '--bare=sk-abcdefgh12345678']).command, ['claude', '--continue'])
  // An unknown flag glued to a following flag-looking value is its own flag and is dropped, never "the value of --model".
  assert.deepEqual(rebuildResumeCommand('claude', ['claude', '--surprise', '--dangerously-skip-permissions', '--model', 'x']).command, ['claude', '--model', 'x', '--continue'])
})

// ---------------------------------------------------------------- credentials

test('a credential in any option form is dropped by name and never reaches the restart line', () => {
  const secret = 'S3cr3tV4lue99'
  const cases = {
    claude: [
      ['--api-key=sk-abcdefgh12345678'], ['--api-key', secret], ['--apiKey', secret], ['--auth-token', secret], ['--password', secret],
      ['--settings', `{"env":{"MY_TOKEN":"${secret}"}}`], ['--settings', `{"env":{"AWS_SECRET_ACCESS_KEY":"${secret}"}}`],
      ['--settings', `{"apiKey": "${secret}"}`], ['--settings', `{"password":"${secret}"}`],
      ['--settings', `{"env":{"X":"ghp_abcdefghijkl"}}`], ['--settings', `{"env":{"X":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig"}}`],
      ['--mcp-config', `{"mcpServers":{"a":{"env":{"API_TOKEN":"${secret}"}}}}`], ['--mcp-config', 'ok.json', `Authorization: ${secret}`],
      ['--name', `API_KEY=${secret}`], ['--append-system-prompt', `use token=${secret}`],
    ],
    codex: [
      ['-c', `model_providers.x.experimental_bearer_token="${secret}"`], ['--config', `api_key=${secret}`], [`-capi_key=${secret}`], [`--config=api_key=${secret}`],
      ['-c', `shell_environment_policy.set.PAT=ghp_abcdefghijkl`], ['-c', `mcp_servers.a.env.MY_SECRET=${secret}`],
      ['-c', `mcp_servers.a.env={ GITHUB_TOKEN = "${secret}" }`],
    ],
  }
  for (const [agent, list] of Object.entries(cases)) {
    for (const flags of list) {
      const rebuilt = rebuildResumeCommand(agent, [agent, '--model', 'x', ...flags])
      const line = rebuilt.command.join(' ')
      assert.ok(!line.includes(secret) && !line.includes('abcdefgh12') && !line.includes('abcdefghijkl') && !line.includes('sig'), `${agent} ${flags.join(' ')} leaked into: ${line}`)
      assert.ok(rebuilt.secretDropped.length + rebuilt.dropped.length > 0, `${flags.join(' ')} is named`)
      assert.ok(![...rebuilt.dropped, ...rebuilt.secretDropped].join(' ').includes(secret), 'the value is never part of what is reported')
    }
  }
})

test('a harmless value that merely mentions a credential word is kept', () => {
  assert.deepEqual(rebuildResumeCommand('claude', ['claude', '--settings', '{"maxTokens": 4096, "verbose": true}']).command, ['claude', '--settings', '{"maxTokens": 4096, "verbose": true}', '--continue'])
  assert.deepEqual(rebuildResumeCommand('claude', ['claude', '--model', 'claude-sonnet']).command, ['claude', '--model', 'claude-sonnet', '--continue'])
})

test('a huge argv word cannot make the credential test slow', () => {
  const huge = 'token'.repeat(30_000)
  const start = process.hrtime.bigint()
  rebuildResumeCommand('claude', ['claude', '--settings', huge, '--add-dir', huge, '--name', 'a'.repeat(120_000)])
  assert.ok(Number(process.hrtime.bigint() - start) / 1e6 < 1500, 'bounded work per word')
})

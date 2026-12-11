import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { trustPolicyFile } from './support/trust.mjs'

/**
 * Pointers to the host login session (runtime directory, session bus, ssh agent) name paths the view
 * does not contain. A tool that trusts them fails: the .NET CLI crashes on a missing /run/user/<uid>.
 * The confined command must not see them: the bus and the agent socket are removed, and the runtime
 * directory is replaced by a private writable directory in the project cache.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

test('the host session pointers do not reach the confined command, other variables do', { skip }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-hostenv-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  for (const dir of [project, home]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'a.txt'), 'x\n')
  // An explicit file keeps passthrough env mode: this test is about the inner guard
  // removing host session pointers, not about the balanced default's env filtering.
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1 }))
  trustPolicyFile(project, { HOME: home })
  const result = spawnSync(process.execPath, [cli, 'run', '--no-browser', '--agent', 'none', '--', 'sh', '-c',
    'printf "xdg=[%s] bus=[%s] ssh=[%s] keep=[%s]" "${XDG_RUNTIME_DIR-unset}" "${DBUS_SESSION_BUS_ADDRESS-unset}" "${SSH_AUTH_SOCK-unset}" "$VAJRA_HOSTENV_KEEP"'], {
    cwd: project,
    env: {
      ...process.env,
      HOME: home,
      XDG_RUNTIME_DIR: '/run/user/424242',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/424242/bus',
      SSH_AUTH_SOCK: '/tmp/ssh-sentinel/agent.1',
      VAJRA_HOSTENV_KEEP: 'kept',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
    encoding: 'utf-8',
    timeout: 60_000,
  })
  assert.equal(result.status, 0, result.stderr)
  // The runtime directory is replaced by a private writable one in the project cache (tools such as the
  // .NET CLI need somewhere to put their lock files); the bus and the agent socket are simply absent.
  assert.match(result.stdout, /^xdg=\[[^\]]*\/\.cache\/vajra\/projects\/[^\]]+\/dotnet\/run\] bus=\[unset\] ssh=\[unset\] keep=\[kept\]$/)
  assert.ok(!result.stdout.includes('424242'), 'the host runtime directory must not reach the command')
})

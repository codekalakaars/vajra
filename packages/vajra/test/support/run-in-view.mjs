#!/usr/bin/env node
// Test-only: run one shell command through the same launch as the real `vajra` shell. That means
// bubblewrap builds the view, shell-inner applies Landlock and seccomp, and the command starts inside
// all three. The guard-only helper (`run-guarded.mjs`) is not enough for a workflow test, because the
// view is what makes a path read-only before Landlock is asked.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', '..', 'dist')
const { prepareLaunch } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)
const { auditGitState, formatGitAudit } = await import(pathToFileURL(join(dist, 'session', 'git-audit.js')).href)

/**
 * Run `sh -c command` in `projectRoot` through bubblewrap, Landlock and seccomp.
 * `bwrapPath` is the one `probeBubblewrap()` found, so a caller can skip first on a machine
 * where the view cannot be built.
 *
 * `options.home` is the home directory the shell sees, and where its per-project tool cache is made.
 * The launch reads `HOME` from the environment, so it is set only for the launch and put back after.
 * Without it a throwaway home is used and removed, so a test never writes into the developer's home.
 */
export function runInView(projectRoot, command, bwrapPath = 'bwrap', options = {}) {
  const temporary = options.home === undefined
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'vajra-home-'))
  const previous = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM }
  let launch
  process.env.HOME = home
  process.env.GIT_CONFIG_GLOBAL = options.gitConfigGlobal ?? '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  try {
    launch = prepareLaunch(projectRoot, bwrapPath, null)
    // Tests must not consult the developer's Git configuration.
    launch.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL
    launch.env.GIT_CONFIG_SYSTEM = process.env.GIT_CONFIG_SYSTEM
    // shell-inner reads this and runs the command instead of the person's interactive shell. It is set on
    // the launch environment only, so a test cannot leave it behind for anything else.
    launch.env.VAJRA_TEST_COMMAND = command
    const result = spawnSync(launch.command, launch.args, { encoding: 'utf-8', env: launch.env })
    const endAudit = launch.gitAudit ? formatGitAudit(auditGitState(projectRoot, launch.gitAudit)).join('') : ''
    const startup = options.printLaunchMessages ? launch.messages.join('') : ''
    return { status: result.status, stdout: result.stdout ?? '', stderr: `${startup}${result.stderr ?? ''}${endAudit}` }
  } finally {
    if (previous.HOME === undefined) delete process.env.HOME
    else process.env.HOME = previous.HOME
    if (previous.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = previous.GIT_CONFIG_GLOBAL
    if (previous.GIT_CONFIG_SYSTEM === undefined) delete process.env.GIT_CONFIG_SYSTEM
    else process.env.GIT_CONFIG_SYSTEM = previous.GIT_CONFIG_SYSTEM
    launch?.cleanup()
    if (temporary) rmSync(home, { recursive: true, force: true })
  }
}

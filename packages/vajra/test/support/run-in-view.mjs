#!/usr/bin/env node
// Test-only: run one shell command through the same launch as the real `vajra` shell. That means
// bubblewrap builds the view, shell-inner applies Landlock and seccomp, and the command starts inside
// all three. The guard-only helper (`run-guarded.mjs`) is not enough for a workflow test, because the
// view is what makes a path read-only before Landlock is asked.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', '..', 'dist')
const { prepareLaunch } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)

/**
 * Run `sh -c command` in `projectRoot` through bubblewrap, Landlock and seccomp.
 * `bwrapPath` is the one `probeBubblewrap()` found, so a caller can skip first on a machine
 * where the view cannot be built.
 */
export function runInView(projectRoot, command, bwrapPath = 'bwrap') {
  const launch = prepareLaunch(projectRoot, bwrapPath, null)
  // shell-inner reads this and runs the command instead of the person's interactive shell. It is set on
  // the launch environment only, so a test cannot leave it behind for anything else.
  launch.env.VAJRA_TEST_COMMAND = command
  try {
    const result = spawnSync(launch.command, launch.args, { encoding: 'utf-8', env: launch.env })
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  } finally {
    launch.cleanup()
  }
}

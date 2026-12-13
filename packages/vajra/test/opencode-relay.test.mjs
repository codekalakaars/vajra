import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeNotice } from '../dist/session/notice.js'

const needed = ['python3', 'bash']
const missing = needed.find(name => spawnSync('sh', ['-c', `command -v ${name}`]).status !== 0)

// Behaves as OpenCode does where the relay matters: Ctrl+Z suspends it with a stop signal to itself, Ctrl+C first clears typed text, and only a quit prints the session line.
const FAKE = `#!/usr/bin/env python3
import os, signal, termios, tty
cooked = termios.tcgetattr(0)
def say(text):
    os.write(1, text.encode())
def screen():
    tty.setraw(0)
    say("\\x1b[?1049h")
screen()
say("FAKE-READY")
draft = False
while True:
    key = os.read(0, 1)
    if key == b"\\x1a":
        termios.tcsetattr(0, termios.TCSADRAIN, cooked)
        say("\\x1b[?1049l")
        os.kill(os.getpid(), signal.SIGTSTP)
        screen()
        say("FAKE-RESUMED")
    elif key == b"x":
        draft = True
        say("FAKE-DRAFT")
    elif key == b"\\x03" and draft:
        draft = False
    elif key in (b"\\x03", b""):
        break
termios.tcsetattr(0, termios.TCSADRAIN, cooked)
say("\\x1b[?1049l\\r\\n  Continue  opencode -s ses_abcdefgh12345678\\r\\n")
`

test('opencode relay: Ctrl+Z suspends as before, and a restart quits OpenCode even with text typed', { skip: missing ? `${missing} is not installed` : false, timeout: 120_000 }, t => {
  const tmp = mkdtempSync('/tmp/vajra-relay-')
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const shims = join(tmp, 'shims')
  const bin = join(tmp, 'bin')
  mkdirSync(shims)
  mkdirSync(bin)
  writeNotice(shims, { writable: [], hidden: [], agents: ['opencode'] })
  writeFileSync(join(bin, 'opencode'), FAKE)
  chmodSync(join(bin, 'opencode'), 0o755)

  const driver = join(import.meta.dirname, 'support', 'relay-driver.py')
  const run = spawnSync('python3', [driver, join(shims, 'opencode'), tmp, `${bin}:${process.env.PATH}`], { encoding: 'utf-8', timeout: 100_000 })

  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(JSON.parse(run.stdout), {
    started: true,
    suspended: true,
    resumed: true,
    typed: true,
    stopped: true,
    code0: true,
    blocking: true,
    noted: 'ses_abcdefgh12345678',
  })
})

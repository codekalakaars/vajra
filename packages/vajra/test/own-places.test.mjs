import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeBubblewrap } from '../dist/view/launch.js'

// Vajra's settings and records can be moved with XDG_CONFIG_HOME and XDG_STATE_HOME. Where a session could change the settings, or reach the records and control sockets, it does not start.

const cli = join(import.meta.dirname, '..', 'dist', 'cli', 'index.js')
const view = probeBubblewrap()
const options = { skip: view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`, timeout: 60_000 }

function start(t, { settings = 'home/.config', records = 'home/.local/state', path = [], args = [], command = ['claude'], separate = false, project = 'project', written = true, grants }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-own-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of [project, 'home/.claude', 'home/.local/share/opencode', 'project/conf', 'project/src', 'tmp', 'bin', 'granted', ...path]) mkdirSync(join(root, dir), { recursive: true })
  const own = join(root, settings, 'vajra')
  if (written) { mkdirSync(own, { recursive: true, mode: 0o700 }); chmodSync(own, 0o700) }
  const text = JSON.stringify({ version: 1, ...(grants === undefined ? {} : { default: { grants } }) }).replaceAll('ROOT', root)
  if (written) writeFileSync(join(own, 'config.json'), text, { mode: 0o600 })
  for (const name of ['claude', 'opencode']) {
    writeFileSync(join(root, 'bin', name), `#!/bin/sh\necho started\nfor file in "${own}/config.json" "${own}/new" "${join(root, records)}/vajra/new"; do (mkdir -p "$(dirname "$file")"; : >> "$file") 2>/dev/null; done\nexit 0\n`)
    chmodSync(join(root, 'bin', name), 0o755)
  }
  execFileSync('git', ['init', '-q'], { cwd: join(root, project) })
  const env = { ...process.env, HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), VAJRA_DASHBOARD: '0', PATH: [join(root, 'bin'), ...path.map(dir => join(root, dir)), process.env.PATH].join(':'), XDG_CONFIG_HOME: join(root, settings), XDG_STATE_HOME: join(root, records) }
  for (const key of ['XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG_DIR', 'VAJRA_GUARD']) delete env[key]
  const run = spawnSync(process.execPath, [cli, ...args, '--headless', ...(separate ? ['--'] : []), ...command], { cwd: join(root, project), env, encoding: 'utf-8', timeout: 50_000 })
  const touched = [join(own, 'new'), join(root, records, 'vajra', 'new')].filter(existsSync)
  assert.equal(existsSync(join(own, 'config.json')) ? readFileSync(join(own, 'config.json'), 'utf-8') : null, written ? text : null)
  return { ...run, touched }
}

const refuses = (t, setup, why) => {
  const { status, stdout, stderr, touched } = start(t, setup)
  assert.equal(status, 125, stdout + stderr)
  assert.doesNotMatch(stdout, /started/)
  assert.match(stderr, why)
  assert.deepEqual(touched, [])
}
const starts = (t, setup) => {
  const { status, stdout, stderr, touched } = start(t, setup)
  assert.equal(status, 0, stderr)
  assert.match(stdout, /started/)
  assert.deepEqual(touched, [], 'and nothing of Vajra\'s own was changed')
}

test('a session that could change Vajra\'s settings does not start', options, t => {
  const why = /could change Vajra's settings in .*XDG_CONFIG_HOME/
  refuses(t, { settings: 'home/.claude' }, why)
  refuses(t, { settings: 'home/.local/share/opencode/deep/er', command: ['opencode'] }, why)
  refuses(t, { settings: 'project/conf', args: ['--allow-edit', 'conf/'] }, why)
  refuses(t, { settings: 'project/conf', args: ['--allow-write', 'conf/vajra/config.json'] }, why)
})

test('a session in the settings folder itself does not start when it could add the file', options, t => {
  refuses(t, { settings: 'project/..', project: 'vajra', written: false }, /could change Vajra's settings/)
  // As in a session on one's own ~/.config before Vajra has any settings: a new folder at the top may be added, so Vajra adds its own first.
  starts(t, { settings: 'project', written: false })
  starts(t, { settings: 'project' })
})

test('a session that could reach Vajra\'s records and control sockets does not start, even if it could only read them', options, t => {
  const why = /could reach Vajra's records and control sockets in .*XDG_STATE_HOME/
  refuses(t, { records: 'home/.claude' }, why)
  refuses(t, { records: 'home/.local/share/opencode', command: ['opencode'] }, why)
  refuses(t, { records: 'home/x/tools', path: ['home/x/tools/bin'] }, why)
})

test('settings and records kept anywhere else change nothing', options, t => {
  starts(t, {})
  starts(t, { command: ['opencode'] })
  // Both in one folder, with what stands in for one of OpenCode's own folders beside them.
  starts(t, { settings: 'home/own', records: 'home/own', command: ['opencode'] })
  // One agent's folder is not in another agent's session.
  starts(t, { settings: 'home/.claude', records: 'home/.claude', command: ['opencode'] })
  starts(t, { settings: 'home/.claude', command: ['echo', 'started'], args: ['run'], separate: true })
  // Inside the project without a right to change them, as in a session on one's own ~/.config.
  starts(t, { settings: 'project/conf' })
  starts(t, { settings: 'project/conf', args: ['--allow-edit', 'src/'] })
  starts(t, { settings: 'home/x/tools', path: ['home/x/tools/bin'] })
  starts(t, { grants: { write: ['ROOT/granted'] } })
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * `vajra bugreport`: the bundle is private by construction, so these tests
 * plant sentinel values — a fake credential in the environment, in a
 * recorded command line, in a file name and in a policy value, plus a home
 * path, a user name and a host name — and fail if any of them reaches the
 * output. The real-CLI runs use a temporary HOME with an empty PATH, so
 * the doctor rows are gathered with nothing to run (no bubblewrap, no
 * agents) and the runs stay fast on any machine.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { buildBugreport, redactBugreportText, capBugreportText, defaultBugreportFilename, BUGREPORT_MAX_BYTES, BUGREPORT_SESSION_MAX_BYTES, BUGREPORT_REMINDER } = await import(pathToFileURL(join(dist, 'cli', 'bugreport.js')).href)
const { ActivityLog } = await import(pathToFileURL(join(dist, 'activity', 'log.js')).href)

const USER = 'sentineluser42'
const HOST = 'sentinelhost42'
const ENV_TOKEN = 'ghp_FAKEsentinel0123456789abcdef'
const ENV_PLAIN = 'SentinelPlainValue9876543210'
const CMD_TOKEN = 'sk-FAKEsentinelCMD0123456789'
const FILE_TOKEN = 'sk-FAKEsentinelFILE0123456789'
const POLICY_NAME = 'SENTINELPOLICYVALUE9876543210'
const DOTENV_TOKEN = 'dotenvsentinel987654321'

function fixture(t, { withSession = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-bugreport-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'homes', USER)
  const project = join(home, 'code', 'proj')
  const stateHome = join(home, '.local', 'state')
  const emptyBin = join(root, 'empty-bin')
  for (const dir of [project, join(project, 'src'), emptyBin, stateHome]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{"name":"x"}\n')
  writeFileSync(join(project, '.env'), `SECRET=${DOTENV_TOKEN}\n`)
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({
    version: 1,
    default: { read: true, write: false, delete: false },
    network: { mode: 'restricted', allow: ['api.example.com:443'] },
    env: { mode: 'filtered', allow: [POLICY_NAME] },
    limits: { maxDisk: '2G', maxProcesses: 123 },
  }, null, 2) + '\n')
  const env = {
    ...process.env,
    HOME: home,
    XDG_STATE_HOME: stateHome,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    USER,
    LOGNAME: USER,
    HOSTNAME: HOST,
    PATH: emptyBin,
    SENTINEL_TOKEN: ENV_TOKEN,
    MY_SECRET_VALUE: ENV_PLAIN,
  }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  const vajra = (args, extraEnv = {}) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env: { ...env, ...extraEnv }, encoding: 'utf-8', timeout: 60_000 })
  const activityDir = () => join(stateHome, 'vajra', 'activity')
  const sessionCount = () => {
    try {
      return readdirSync(activityDir()).length
    } catch {
      return 0
    }
  }
  if (withSession) {
    const log = ActivityLog.start({
      project,
      agent: 'claude',
      command: ['claude', `--token=${CMD_TOKEN}`],
      policy: '.vajra.json',
      network: 'restricted',
      sources: { net: true, exec: true, files: true, changes: true },
    }, activityDir())
    log.append({ kind: 'exec', pid: 4242, argv: ['agent', 'build', `--token=${CMD_TOKEN}`, CMD_TOKEN] })
    log.append({ kind: 'net', host: 'api.example.com', port: 443, outcome: 'allowed' })
    log.append({ kind: 'net', host: 'bad.example.com', port: 443, outcome: 'denied', reason: 'not in the allowlist' })
    log.append({
      kind: 'file',
      op: 'write',
      path: join(project, `src-${FILE_TOKEN}.txt`),
      zone: 'project',
      inView: false,
      denied: { kind: 'hidden', rule: `hidden by a rule naming ${FILE_TOKEN}`, fix: 'grant it on the control page' },
    })
    log.append({ kind: 'change', t: Date.now(), op: 'created', path: `src-${FILE_TOKEN}.txt` })
    log.append({ kind: 'note', t: Date.now(), text: `ran as ${USER} on ${HOST} \x1b[31mred\x1b[0m token=${CMD_TOKEN}` })
    log.end(3)
  }
  return { root, home, project, stateHome, env, vajra, activityDir, sessionCount }
}

const sentinelsOf = fx => [fx.home, fx.project, USER, HOST, ENV_TOKEN, ENV_PLAIN, CMD_TOKEN, FILE_TOKEN, POLICY_NAME, DOTENV_TOKEN]

test('redactBugreportText: home, project, names, environment values, credential shapes and escapes never survive', () => {
  const home = '/home/sentineluser42'
  const project = `${home}/code/proj`
  const text = [
    `home ${home} project ${project}`,
    `user ${USER} host ${HOST}`,
    `env ${ENV_PLAIN} --token=${CMD_TOKEN} bare ${FILE_TOKEN}`,
    `url https://someone:${ENV_PLAIN}@example.com/x`,
    'esc \x1b[31mred\x1b[0m plain',
  ].join('\n')
  const out = redactBugreportText(text, {
    projectPaths: [project],
    homePaths: [home],
    roots: [],
    usernames: [USER],
    hostnames: [HOST],
    literals: [ENV_PLAIN],
  })
  for (const sentinel of [home, project, USER, HOST, ENV_PLAIN, CMD_TOKEN, FILE_TOKEN]) {
    assert.ok(!out.includes(sentinel), `sentinel survived redaction: ${sentinel}`)
  }
  assert.ok(!out.includes('\x1b'), 'a raw escape character survived')
  assert.match(out, /<project>/)
  assert.match(out, /<redacted>/)
  assert.match(out, /\\x1b\[31m/, 'the escape is shown as visible text')
  // A long unbroken run (a capped session summary can be one) must not make the URL-password
  // pass quadratic: the scheme match is bounded, so this stays a fast linear scan.
  const longRun = redactBugreportText(`${'y'.repeat(70_000)} https://someone:${ENV_PLAIN}@example.com/x`, {
    projectPaths: [], homePaths: [], roots: [], usernames: [], hostnames: [], literals: [],
  })
  assert.ok(!longRun.includes(ENV_PLAIN), 'a URL password after a long run survived redaction')
  assert.match(longRun, /<redacted>@example\.com/)
})

test('capBugreportText: the cut says so in the text and the byte cap holds', () => {
  const capped = capBugreportText('x'.repeat(BUGREPORT_MAX_BYTES + 5000), BUGREPORT_MAX_BYTES, '> cut note')
  assert.equal(capped.truncated, true)
  assert.ok(Buffer.byteLength(capped.text, 'utf-8') <= BUGREPORT_MAX_BYTES)
  assert.match(capped.text, /> cut note/)
  const whole = capBugreportText('short', BUGREPORT_MAX_BYTES, '> cut note')
  assert.equal(whole.truncated, false)
  assert.equal(whole.text, 'short')
})

test('defaultBugreportFilename is a timestamped vajra-bugreport name', () => {
  assert.match(defaultBugreportFilename(new Date(2026, 0, 2, 3, 4, 5, 6)), /^vajra-bugreport-20260102-030405006\.md$/)
})

test('buildBugreport with fakes: doctor sentinels are scrubbed and the session cap cuts with a note', async t => {
  const fx = fixture(t, { withSession: true })
  const report = {
    checklist: {
      ready: false,
      lines: [],
      rows: [{
        id: 'kernel', name: 'Kernel', status: 'ok',
        text: `kernel of ${fx.home} user ${USER}`, detail: null, fix: null,
        data: { path: fx.home, note: `ran on ${HOST}` },
      }],
    },
    problems: [],
    caps: { platform: 'linux', filesystem: 'enforced', abi: 4 },
    kernel: '6.8.0',
  }
  const resolution = {
    policy: { network: { mode: 'restricted' }, git: 'read-only', env: { mode: 'filtered' } },
    effectivePreset: 'balanced',
    user: null,
    limits: { maxProcesses: 5 },
    limitSources: { maxDisk: 'built-in defaults', maxProcesses: 'project' },
    overload: {},
    floorLines: [],
  }
  const built = await buildBugreport({
    env: fx.env,
    cwd: fx.project,
    doctorReport: async () => report,
    capabilities: () => ({ platform: 'linux', filesystem: 'enforced', abi: 4 }),
    policyResolution: () => resolution,
    sessionMarkdown: async () => ({ markdown: `session ${'y'.repeat(BUGREPORT_SESSION_MAX_BYTES + 4096)}`, project: fx.project }),
  })
  assert.equal(built.sessionIncluded, true)
  assert.equal(built.truncated, true)
  assert.ok(Buffer.byteLength(built.content, 'utf-8') <= BUGREPORT_MAX_BYTES)
  assert.match(built.content, /Session summary truncated/)
  assert.match(built.content, /<project>/)
  assert.match(built.content, /no limit \(source: built-in defaults\)|bytes\) \(source: built-in defaults\)/)
  assert.match(built.content, /Session process limit: 5 \(source: project\)/)
  for (const sentinel of sentinelsOf(fx)) {
    assert.ok(!built.content.includes(sentinel), `sentinel reached the built report: ${sentinel}`)
  }
})

test('a real run with no session and no state directory writes the bundle, mode 0600, with the reminder', t => {
  const fx = fixture(t)
  const run = fx.vajra(['bugreport'])
  assert.equal(run.status, 0, run.stderr)
  const lines = run.stdout.trim().split('\n')
  assert.equal(lines.length, 1 + BUGREPORT_REMINDER.length, run.stdout)
  assert.match(lines[0], /^Wrote .+vajra-bugreport-\d{8}-\d{6}\d{3}\.md$/)
  assert.deepEqual(lines.slice(1), [...BUGREPORT_REMINDER])
  const file = lines[0].slice('Wrote '.length)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const content = readFileSync(file, 'utf-8')
  for (const expected of ['# Vajra bug report', 'Vajra version:', 'Node version:', 'Kernel:', 'Distro (os-release ID/VERSION_ID):', 'Architecture:', 'Landlock ABI:', 'Bubblewrap version:', 'cgroup v2 delegation:', '## Doctor', '`restricted-network`', 'skipped here', '## Policy and limits', 'Effective policy source:', 'Disk growth limit:', 'Session process limit:', '## Session', 'no session has been recorded yet']) {
    assert.ok(content.includes(expected), `bundle is missing ${expected}`)
  }
  for (const sentinel of sentinelsOf(fx)) {
    assert.ok(!content.includes(sentinel), `sentinel reached the bundle: ${sentinel}`)
  }
  assert.equal(fx.sessionCount(), 0, 'bugreport must not start a session')
})

test('a real run naming the last session scrubs every planted sentinel and starts no session', t => {
  const fx = fixture(t, { withSession: true })
  assert.equal(fx.sessionCount(), 1)
  const output = join(fx.project, 'report.md')
  const run = fx.vajra(['bugreport', '--session', 'last', '--output', output])
  assert.equal(run.status, 0, run.stderr)
  assert.equal(statSync(output).mode & 0o777, 0o600)
  const content = readFileSync(output, 'utf-8')
  for (const sentinel of sentinelsOf(fx)) {
    assert.ok(!content.includes(sentinel), `sentinel reached the bundle: ${sentinel}`)
  }
  assert.ok(!content.includes('\x1b'), 'a raw escape character reached the bundle')
  assert.match(content, /x1b/, 'the escape is shown as visible text, not as a control character')
  assert.match(content, /<project>/)
  assert.match(content, /~/, 'the home directory is shown as ~')
  // The sanitised session summary is really there: hosts, the denied attempt, the exit code.
  assert.match(content, /api\.example\.com/)
  assert.match(content, /bad\.example\.com/)
  assert.match(content, /\| Exit code \| 3 \|/)
  assert.match(content, /denied by policy evaluation/)
  // The policy contributes modes and sources, never its values.
  assert.match(content, /Effective policy source: `\.vajra\.json`/)
  assert.match(content, /Disk growth limit: .* \(source: project\)/)
  assert.match(content, /Session process limit: 123 \(source: project\)/)
  assert.match(content, /Keys written in/)
  assert.equal(fx.sessionCount(), 1, 'bugreport must not start a session')
})

test('--json prints the path as JSON and still writes Markdown', t => {
  const fx = fixture(t, { withSession: true })
  const output = join(fx.project, 'report.json-mode.md')
  const run = fx.vajra(['bugreport', '--session', 'last', '--output', output, '--json'])
  assert.equal(run.status, 0, run.stderr)
  const printed = JSON.parse(run.stdout)
  assert.equal(printed.path, output)
  assert.equal(printed.sessionIncluded, true)
  assert.equal(printed.truncated, false)
  assert.match(readFileSync(output, 'utf-8'), /^# Vajra bug report/)
})

test('an unknown session is a note in the file, still exit 0 and no stack trace', t => {
  const fx = fixture(t, { withSession: true })
  const output = join(fx.project, 'report.md')
  const run = fx.vajra(['bugreport', '--session', 'no-such-session', '--output', output])
  assert.equal(run.status, 0, run.stderr)
  const content = readFileSync(output, 'utf-8')
  assert.match(content, /Session summary: could not be included for `no-such-session`/)
  assert.ok(!content.includes('Error:'), 'the bundle must not carry a stack trace')
  assert.ok(!run.stderr.includes('at Object'), 'stderr must not carry a stack trace')
})

test('refuses to overwrite an existing file and to follow a symbolic link', t => {
  const fx = fixture(t)
  const existing = join(fx.project, 'report.md')
  writeFileSync(existing, 'keep me\n')
  const overwrite = fx.vajra(['bugreport', '--output', existing])
  assert.equal(overwrite.status, 1)
  assert.equal(overwrite.stdout, '')
  assert.match(overwrite.stderr, /already exists/)
  assert.equal(readFileSync(existing, 'utf-8'), 'keep me\n')

  const target = join(fx.project, 'target.md')
  writeFileSync(target, 'keep me too\n')
  const link = join(fx.project, 'link.md')
  symlinkSync(target, link)
  const throughLink = fx.vajra(['bugreport', '--output', link])
  assert.equal(throughLink.status, 1)
  assert.equal(throughLink.stdout, '')
  assert.match(throughLink.stderr, /symbolic link/)
  assert.equal(readFileSync(target, 'utf-8'), 'keep me too\n')
  assert.equal(lstatSync(target).isFile(), true)
})

test('bad options are usage errors and --help names the flags', t => {
  const fx = fixture(t)
  for (const args of [['bugreport', '--output', ''], ['bugreport', '--session', ''], ['bugreport', '--bogus'], ['bugreport', 'extra']]) {
    const run = fx.vajra(args)
    assert.equal(run.status, 125, `${args.join(' ')}: ${run.stderr}`)
    assert.equal(run.stdout, '')
  }
  const help = fx.vajra(['bugreport', '--help'])
  assert.equal(help.status, 0, help.stderr)
  for (const flag of ['--session', '--output', '--json']) assert.ok(help.stdout.includes(flag), `help is missing ${flag}`)
})

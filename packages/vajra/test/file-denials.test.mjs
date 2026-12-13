import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { createFileDenialEvaluator, DeniedTracker, MAX_DISTINCT_DENIED } = await import(pathToFileURL(join(dist, 'activity', 'file-denials.js')).href)
const { summarize, suggest } = await import(pathToFileURL(join(dist, 'activity', 'summary.js')).href)
const { sessionSummaryLines } = await import(pathToFileURL(join(dist, 'activity', 'session-summary.js')).href)

const snapshot = {
  project: '/proj',
  hidden: ['hidden', 'secret.env'],
  protectedPaths: ['/proj/.git/config'],
  creatable: ['out'],
  files: {
    'box/': { read: true, write: true, edit: true, delete: true },
    'hidden/': { read: false },
    'ro.txt': { read: true },
    'secret.env': { read: false },
  },
  defaultRights: { read: true, write: false, delete: false },
  fromFile: true,
  preset: 'balanced',
  git: 'read-only',
  policyFile: '/proj/.vajra.json',
  readOnlyGrants: ['/usr', '/opt/toolchain'],
  readWriteGrants: ['/home/user/.cursor'],
  agentState: ['/home/user/.claude'],
  toolCache: ['/cache/proj', '/tmp/vajra-tmp'],
  grantedRead: ['/home/user/docs'],
  grantedWrite: [],
}

const evaluate = createFileDenialEvaluator(snapshot)

test('file denials: allowed operations get no verdict', () => {
  assert.equal(evaluate('/proj/box/a.txt', 'read'), null)
  assert.equal(evaluate('/proj/box/a.txt', 'write'), null)
  assert.equal(evaluate('/proj/box/a.txt', 'delete'), null)
  assert.equal(evaluate('/proj/box/a.txt', 'rename', '/proj/box/b.txt'), null)
  assert.equal(evaluate('/proj/missing.txt', 'read'), null, 'a readable default: a missing file is not a policy denial')
  assert.equal(evaluate('/proj/ro.txt', 'read'), null)
  assert.equal(evaluate('/home/user/.claude/state.json', 'write'), null, 'agent state is writable')
  assert.equal(evaluate('/cache/proj/x', 'write'), null, 'the tool cache is writable')
  assert.equal(evaluate('/tmp/vajra-tmp/x', 'write'), null, 'the session tmp directory is writable')
  assert.equal(evaluate('/usr/bin/tool', 'read'), null)
  assert.equal(evaluate('/opt/toolchain/bin/tool', 'read'), null)
  assert.equal(evaluate('/home/user/docs/a.md', 'read'), null, 'a user-config read grant')
  assert.equal(evaluate('/dev/null', 'write'), null)
})

test('file denials: hidden project paths are ENOENT denials naming the read:false rule', () => {
  const hidden = evaluate('/proj/hidden/s.txt', 'read')
  assert.equal(hidden.kind, 'hidden')
  assert.match(hidden.rule, /read: false/)
  assert.match(hidden.rule, /ENOENT/)
  assert.match(hidden.fix, /vajra why \/proj\/hidden\/s\.txt/)
  const secret = evaluate('/proj/secret.env', 'read')
  assert.equal(secret.kind, 'hidden')
  assert.match(secret.rule, /secret mask/)
  const writeHidden = evaluate('/proj/hidden/s.txt', 'write')
  assert.equal(writeHidden.kind, 'hidden', 'hidden wins over any write right')
})

test('file denials: project rights refuse by the deciding entry or the default', () => {
  const writeRo = evaluate('/proj/ro.txt', 'write')
  assert.equal(writeRo.kind, 'refused')
  assert.match(writeRo.rule, /\.vajra\.json entry "ro\.txt" gives readable/)
  assert.match(writeRo.fix, /add "write": true to "ro\.txt" in \.vajra\.json/)
  const writeDefault = evaluate('/proj/src/new.txt', 'create')
  assert.equal(writeDefault.kind, 'refused')
  assert.match(writeDefault.rule, /no entry in \.vajra\.json names "src\/new\.txt", so the file's default gives readable/)
  assert.match(writeDefault.fix, /add a "src\/": \{ "write": true \} entry/)
  const writeRoot = evaluate('/proj/root.txt', 'write')
  assert.match(writeRoot.fix, /add a "root\.txt": \{ "write": true \} entry/, 'a root-level fix names the file, never an empty key')
  const createRoot = evaluate('/proj/new-root.txt', 'create')
  assert.match(createRoot.fix, /allow new names at the project root with "create": true/)
  const deleteRo = evaluate('/proj/ro.txt', 'delete')
  assert.equal(deleteRo.kind, 'refused')
  assert.match(deleteRo.fix, /add "delete": true/)
  const renameIntoRo = evaluate('/proj/box/a.txt', 'rename', '/proj/ro.txt')
  assert.equal(renameIntoRo.kind, 'refused', 'a rename whose destination cannot be written is denied at the destination')
  const renameFromRo = evaluate('/proj/ro.txt', 'rename', '/proj/box/b.txt')
  assert.equal(renameFromRo.kind, 'refused', 'a rename whose source folder gives no delete is denied at the source')
  assert.match(renameFromRo.fix, /"delete": true/)
  const renameHiddenSource = evaluate('/proj/hidden/s.txt', 'rename', '/proj/box/b.txt')
  assert.equal(renameHiddenSource.kind, 'hidden')
})

test('file denials: the policy file and protected git metadata stay refused', () => {
  const policy = evaluate('/proj/.vajra.json', 'write')
  assert.equal(policy.kind, 'refused')
  assert.match(policy.rule, /stays read-only and undeletable/)
  const git = evaluate('/proj/.git/config', 'write')
  assert.equal(git.kind, 'refused')
  assert.match(git.rule, /protected git metadata/)
  assert.equal(evaluate('/proj/.git/config', 'read'), null, 'protected metadata is still readable')
})

test('file denials: a read-only .git names git commit mode, never a refused .git path entry', () => {
  const index = evaluate('/proj/.git/index.lock', 'write')
  assert.equal(index.kind, 'refused')
  assert.match(index.rule, /git is read-only in this project, so "\.git\/index\.lock" cannot be written; path rules cannot name anything under \.git/)
  assert.match(index.fix, /enable git commit mode for this project: the top-level "git": "commit" in \.vajra\.json \(trusted with vajra trust\), the dashboard's Git mode, or --git commit for this run/)
  assert.doesNotMatch(index.fix, /add a "\.git\/?": \{ "write": true \}/)

  const nested = evaluate('/proj/src/vendor/.git/index', 'write')
  assert.equal(nested.kind, 'refused')
  assert.match(nested.fix, /add a "src\/vendor\/": \{ "write": true \} entry to \.vajra\.json \(path rules cannot name anything under a \.git folder/)
  assert.doesNotMatch(nested.fix, /src\/vendor\/\.git":/)

  const commit = createFileDenialEvaluator({ ...snapshot, git: 'commit' })
  const config = commit('/proj/.git/config', 'write')
  assert.match(config.fix, /run git commands that change it from outside the shell/)
  assert.doesNotMatch(config.fix, /enable git commit mode/)
})

test('file denials: create folders allow new names and what is made in them', () => {
  assert.equal(evaluate('/proj/out/new.txt', 'create'), null)
  assert.equal(evaluate('/proj/out/new.txt', 'mkdir'), null)
  assert.equal(evaluate('/proj/out/made.txt', 'write'), null, 'a file made in the session in a create folder can be rewritten')
})

test('file denials: outside the project is hidden when not in the view, refused when read-only granted', () => {
  const home = evaluate('/home/user/.bash_history', 'read', undefined, false)
  assert.equal(home.kind, 'hidden')
  assert.match(home.rule, /not granted \(deny by default\)/)
  const homePresent = evaluate('/home/user/.bash_history', 'read', undefined, true)
  assert.equal(homePresent.kind, 'refused', 'a name that exists in the view but is granted nothing is a Landlock refusal')
  const systemWrite = evaluate('/usr/bin/tool', 'write')
  assert.equal(systemWrite.kind, 'refused')
  assert.match(systemWrite.rule, /read-only/)
  const grantedWrite = evaluate('/home/user/docs/a.md', 'write')
  assert.equal(grantedWrite.kind, 'refused')
  assert.match(grantedWrite.rule, /granted read-only/)
  const procWrite = evaluate('/proc/self/mem', 'write')
  assert.equal(procWrite.kind, 'refused')
})

test('file denials: a commit-mode tree makes unprotected .git writable', () => {
  const commit = createFileDenialEvaluator({ ...snapshot, git: 'commit' })
  assert.equal(commit('/proj/.git/refs/heads/main', 'write'), null)
  assert.equal(commit('/proj/.git/config', 'write').kind, 'refused', 'protected pieces stay refused in commit mode')
})

test('file denials: the tracker caps distinct denied paths and says so', () => {
  const tracker = new DeniedTracker(evaluate, 2)
  assert.ok(tracker.verdict('/proj/ro.txt', 'write'))
  assert.ok(tracker.verdict('/proj/src/a.txt', 'write'))
  assert.equal(tracker.capped, false)
  assert.equal(tracker.verdict('/proj/src/b.txt', 'write'), null, 'a third distinct denied path goes unmarked')
  assert.equal(tracker.capped, true)
  assert.ok(tracker.verdict('/proj/ro.txt', 'write'), 'a repeat of a marked path keeps its verdict')
  assert.equal(tracker.verdict('/proj/box/a.txt', 'read'), null, 'allowed attempts are never verdicts')
  assert.equal(tracker.capped, true)
  assert.equal(MAX_DISTINCT_DENIED, 1000)
})

test('file denials: the summary groups denied attempts by path and operation with counts', () => {
  const denied = { kind: 'refused', rule: 'r', fix: 'f' }
  const summary = summarize([
    { kind: 'file', t: 1, op: 'write', path: '/proj/ro.txt', comm: 'sh', zone: 'project', denied },
    { kind: 'file', t: 2, op: 'write', path: '/proj/ro.txt', comm: 'sh', zone: 'project', denied },
    { kind: 'file', t: 3, op: 'read', path: '/proj/hidden/s.txt', comm: 'cat', zone: 'project', inView: false, denied: { kind: 'hidden', rule: 'h', fix: 'hf' } },
    { kind: 'file', t: 4, op: 'write', path: '/proj/box/a.txt', comm: 'sh', zone: 'project' },
  ])
  const project = summary.attempts.find(attempt => attempt.zone === 'project')
  assert.deepEqual(project.denied, [
    { path: '/proj/ro.txt', op: 'write', kind: 'refused', rule: 'r', fix: 'f', count: 2 },
    { path: '/proj/hidden/s.txt', op: 'read', kind: 'hidden', rule: 'h', fix: 'hf', count: 1 },
  ])
  const suggestions = suggest(summary, null, 'open')
  const denial = suggestions.find(item => item.why.includes('policy evaluation'))
  assert.ok(denial, `a denial suggestion exists: ${JSON.stringify(suggestions)}`)
  assert.match(denial.why, /denied 3 file operations/)
  assert.equal(denial.command, 'vajra why /proj/ro.txt')
})

test('file denials: the end-of-session summary counts them on one line, with the fix as its suggestion', () => {
  const denied = { kind: 'refused', rule: 'r', fix: 'add "write": true to "ro.txt" in .vajra.json; check: vajra why /proj/ro.txt' }
  const events = [
    { kind: 'file', t: 1, op: 'write', path: '/proj/ro.txt', zone: 'project', denied },
    { kind: 'file', t: 2, op: 'write', path: '/proj/src/a.txt', zone: 'project', denied: { ...denied, fix: 'fix a' } },
    { kind: 'file', t: 3, op: 'write', path: '/proj/src/b.txt', zone: 'project', denied: { ...denied, fix: 'fix b' } },
    { kind: 'file', t: 4, op: 'write', path: '/proj/src/c.txt', zone: 'project', denied: { ...denied, fix: 'fix c' } },
  ]
  const lines = sessionSummaryLines({ summary: summarize(events), agent: null, network: 'open', exitCode: 1 })
  assert.ok(lines.length >= 1 && lines.length <= 2, lines.join('\n'))
  assert.match(lines[0], /4 denied file attempts by policy evaluation \(.*… \+1 more\); see vajra activity show last/)
  assert.match(lines[1], /vajra: suggestion: add "write": true/)
  // A run that went on to succeed still names the blocked attempt with its fix: a shell script's
  // exit code is its last command's, so exit 0 says nothing about an earlier denied write.
  const ok = sessionSummaryLines({ summary: summarize(events), agent: null, network: 'open', exitCode: 0 })
  assert.match(ok[0], /4 denied file attempts by policy evaluation/)
  assert.match(ok.join('\n'), /vajra: suggestion: add "write": true/)
  assert.deepEqual(sessionSummaryLines({ summary: summarize([]), agent: null, network: 'open', exitCode: 1 }), [])
})

test('file denials: the summary shows a denied path inside the project short, and its fix beside a network suggestion', () => {
  const denied = { kind: 'refused', rule: 'r', fix: 'add "write": true to "ro.txt" in .vajra.json; check: vajra why /proj/ro.txt' }
  const lines = sessionSummaryLines({
    summary: summarize([
      { kind: 'file', t: 1, op: 'write', path: '/proj/ro.txt', zone: 'project', denied },
      { kind: 'net', t: 2, host: 'one.example', port: 443, outcome: 'denied' },
    ]),
    agent: 'claude', network: 'restricted', exitCode: 1, project: '/proj',
  })
  assert.match(lines[0], /1 denied file attempt by policy evaluation \(ro\.txt\)/, lines.join('\n'))
  assert.doesNotMatch(lines[0], /\/proj\/ro\.txt/, 'the long absolute path is not what the summary shows')
  assert.match(lines.join('\n'), /1 host refused \(one\.example:443\)/)
  assert.match(lines.join('\n'), /vajra: suggestion: vajra config set claude network\.allow one\.example:443/)
  assert.match(lines.join('\n'), /vajra: suggestion: add "write": true to "ro\.txt"/, 'both suggestions are shown, not only the network one')
})

test('file denials: hostile paths cannot forge lines in the summary', () => {
  const hostile = 'bad\u001b[31m\nforged.txt'
  const events = [
    { kind: 'file', t: 1, op: 'write', path: `/proj/${hostile}`, zone: 'project', denied: { kind: 'refused', rule: `r ${hostile}`, fix: `add it; check: vajra why /proj/${hostile}` } },
  ]
  const lines = sessionSummaryLines({ summary: summarize(events), agent: null, network: 'open', exitCode: 1 })
  for (const line of lines) {
    assert.doesNotMatch(line, /\n|\x1b/, 'no raw newline or ESC reaches the terminal')
  }
  assert.match(lines[0], /bad\\x1b\[31m\\x0aforged\.txt/)
})

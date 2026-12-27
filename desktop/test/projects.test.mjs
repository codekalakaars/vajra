import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSessions, showSessionScript } from '../dist/main/dashboard.js'
import { groupProjects, OpenedProjects, sessionTitle } from '../dist/main/projects.js'

const root = mkdtempSync(join(tmpdir(), 'vajra-projects-'))
after(() => rmSync(root, { recursive: true, force: true }))

let made = 0
const record = fields => readSessions({ sessions: [{ id: `s${made += 1}`, pid: made, state: 'ended', project: '/work/app', agent: null, command: null, name: null, startedAt: new Date(made * 1000).toISOString(), exitCode: 0, ...fields }] })[0]
const terminal = fields => ({ key: 1, project: '/work/app', title: 'Shell', startedAt: 5_000_000, id: null, exited: null, ...fields })

test('a project keeps the history of every session in it: what runs first, then the newest', () => {
  const old = record({ agent: 'claude' })
  const running = record({ state: 'running' })
  const newest = record({ command: ['npm', 'test'], exitCode: 1 })
  const elsewhere = record({ project: '/work/site' })
  const { listed } = groupProjects(['/work/site', '/work/app'], [old, running, newest, elsewhere], [])
  assert.deepEqual(listed.map(one => [one.name, one.running, one.sessions.map(row => row.id)]), [['site', 0, [elsewhere.id]], ['app', 1, [running.id, newest.id, old.id]]])
  assert.deepEqual(listed[1].sessions.map(row => row.title), ['Shell', 'npm test', 'Claude Code'])
})

test('a terminal and its record are one session, and a tab that ended keeps its place', () => {
  const mine = record({ state: 'running', helperWaiting: true })
  const both = groupProjects(['/work/app'], [mine], [terminal({ id: mine.id })]).listed[0]
  assert.deepEqual(both.sessions.map(row => [row.key, row.id, row.waiting]), [[1, mine.id, true]])
  assert.equal(both.waiting, true)
  const ended = groupProjects(['/work/app'], [mine], [terminal({ id: mine.id, exited: 0 })]).listed[0]
  assert.deepEqual(ended.sessions.map(row => [row.state, row.waiting]), [['ended', false]])
})

test('a folder never opened here is listed while something runs in it, and set apart once nothing does', () => {
  const running = record({ project: '/work/other', state: 'running', helperWaiting: true })
  assert.deepEqual(groupProjects([], [running], []).listed.map(one => [one.path, one.opened, one.waiting]), [['/work/other', false, true]])
  const ended = groupProjects(['/work/app'], [{ ...running, state: 'ended' }], [])
  assert.deepEqual([ended.listed.map(one => one.path), ended.others.map(one => one.path)], [['/work/app'], ['/work/other']])
})

test('two folders with the same name stay two projects, and a record without a folder has its own place', () => {
  const { listed, others } = groupProjects(['/a/app', '/b/app'], [record({ project: '/a/app' }), record({ project: null })], [])
  assert.deepEqual(listed.map(one => [one.path, one.sessions.length]), [['/a/app', 1], ['/b/app', 0]])
  assert.deepEqual(others.map(one => [one.path, one.name]), [['', 'Folder not recorded']])
})

test('a session is called by its given name, its agent or its command', () => {
  assert.equal(sessionTitle(record({ agent: 'claude', name: 'claude@app' })), 'Claude Code')
  assert.equal(sessionTitle(record({ name: 'shell@app' })), 'Shell')
  assert.equal(sessionTitle(record({ agent: 'claude', name: 'fix login' })), 'fix login')
  assert.equal(sessionTitle(record({ agent: 'constructor', command: ['make'] })), 'make')
  assert.equal(sessionTitle(record({ command: ['x'.repeat(500)] })).length, 80)
})

test('opened projects are kept between runs, and a damaged file is an empty list', () => {
  const file = join(root, 'new', 'projects.json')
  const first = new OpenedProjects(file)
  assert.equal(first.open('/work/app'), true)
  first.open('/work/site')
  first.open('/work/app')
  assert.deepEqual([first.paths, first.current], [['/work/site', '/work/app'], '/work/app'])
  const again = new OpenedProjects(file)
  assert.deepEqual([again.paths, again.current], [['/work/site', '/work/app'], '/work/app'])
  again.forget('/work/app')
  assert.deepEqual([new OpenedProjects(file).paths, new OpenedProjects(file).current], [['/work/site'], null])
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf-8'))), ['projects', 'current'])
  for (const bad of ['{"projects":["/a"', 'null', '{"projects":"/a","current":"/a"}', '{"projects":["relative",3,null],"current":"relative"}']) {
    writeFileSync(file, bad)
    const read = new OpenedProjects(file)
    assert.deepEqual([read.paths, read.current], [[], null], bad)
  }
})

test('a list that cannot be saved says so and still works until the app closes', () => {
  writeFileSync(join(root, 'file'), '')
  const projects = new OpenedProjects(join(root, 'file', 'projects.json'))
  assert.equal(projects.open('/work/app'), false)
  assert.equal(projects.current, '/work/app')
})

test('an id reaches the dashboard page only as text', () => {
  const script = showSessionScript('x"); alert(1); ("')
  assert.ok(script.endsWith('("x\\"); alert(1); (\\"")'))
})

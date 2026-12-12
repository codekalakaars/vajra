import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { activityRoot, assertDirCreatable } from '../activity/log.js'

// History copies live in the state directory the confined view does not contain, so the agent can neither read them nor plant one; a link, non-directory or not-ours directory is refused.
// A text equal to the newest entry is not saved again, or `undo --steps` would land on the text already there.

export const POLICY_HISTORY_LIMIT = 20

const ENTRY_NAME = /^(\d+)-[0-9a-f]{8}\.json$/

export interface PolicyHistoryEntry {
  name: string
  time: number
  text: string
  path: string
}

export function projectHistoryKey(projectReal: string): string {
  return createHash('sha256').update(projectReal).digest('hex').slice(0, 32)
}

export function policyHistoryRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(activityRoot(env)), 'policy-history')
}

export function policyHistoryDir(projectReal: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(policyHistoryRoot(env), projectHistoryKey(projectReal))
}

function ownedPrivateDir(dir: string): boolean {
  try {
    const info = lstatSync(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) return false
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return false
    if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700)
    return true
  } catch {
    return false
  }
}

export function preparePolicyHistoryDir(projectReal: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const root = policyHistoryRoot(env)
  const dir = join(root, projectHistoryKey(projectReal))
  try {
    for (const level of [root, dir]) {
      let exists = true
      try { lstatSync(level) } catch { exists = false }
      if (!exists) {
        assertDirCreatable(level, 'the policy-history directory', 'make it writable or point XDG_STATE_HOME at a writable directory, then run the command again')
        mkdirSync(level, { recursive: true, mode: 0o700 })
      }
      if (!ownedPrivateDir(level)) return null
    }
    return dir
  } catch {
    return null
  }
}

function entryNames(dir: string): string[] {
  let names: string[]
  try { names = readdirSync(dir) } catch { return [] }
  return names.filter(name => {
    if (!ENTRY_NAME.test(name)) return false
    try {
      const info = lstatSync(join(dir, name))
      return info.isFile() && !info.isSymbolicLink()
    } catch {
      return false
    }
  })
}

const entryTime = (name: string): number => Number(ENTRY_NAME.exec(name)?.[1] ?? 0)

const newestFirst = (a: string, b: string): number => entryTime(b) - entryTime(a) || (b < a ? -1 : b > a ? 1 : 0)

// Two saves in this process must not share a millisecond time, or their names would order by hash.
let lastSavedTime = 0

export function savePolicyHistory(projectReal: string, text: string, env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): string | null {
  if (text === '') return null
  const dir = preparePolicyHistoryDir(projectReal, env)
  if (dir === null) throw new Error(`the policy history directory ${policyHistoryDir(projectReal, env)} is a link, is not a directory, or is not owned by you; refusing to write policy history there`)
  const names = entryNames(dir).sort(newestFirst)
  const newest = names[0]
  if (newest !== undefined) {
    try {
      if (readFileSync(join(dir, newest), 'utf-8') === text) return null
    } catch {   }
  }
  const suffix = createHash('sha256').update(text).digest('hex').slice(0, 8)
  let time = Math.max(now, lastSavedTime + 1, ...(newest === undefined ? [] : [entryTime(newest) + 1]))
  for (;;) {
    const name = `${time}-${suffix}.json`
    try {
      writeFileSync(join(dir, name), text, { mode: 0o600, flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') { time += 1; continue }
      throw error
    }
    try { chmodSync(join(dir, name), 0o600) } catch {   }
    lastSavedTime = time
    prunePolicyHistory(dir)
    return name
  }
}

function prunePolicyHistory(dir: string): void {
  const names = entryNames(dir).sort(newestFirst)
  for (const name of names.slice(POLICY_HISTORY_LIMIT)) {
    try { unlinkSync(join(dir, name)) } catch {   }
  }
}

export function recordPolicyHistory(projectReal: string, text: string, env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    return savePolicyHistory(projectReal, text, env)
  } catch (error) {
    process.stderr.write(`vajra: warning: could not save a copy of the previous .vajra.json to the policy history (${error instanceof Error ? error.message : String(error)}); the edit still applies, but it cannot be undone with vajra undo\n`)
    return null
  }
}

export function removePolicyHistoryEntry(projectReal: string, name: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!ENTRY_NAME.test(name)) return
  const dir = policyHistoryDir(projectReal, env)
  const info = lstatSync(join(dir, name))
  if (!info.isFile() || info.isSymbolicLink()) return
  unlinkSync(join(dir, name))
}

export function listPolicyHistory(projectReal: string, env: NodeJS.ProcessEnv = process.env): PolicyHistoryEntry[] {
  const dir = policyHistoryDir(projectReal, env)
  let exists = true
  try { lstatSync(dir) } catch { exists = false }
  if (!exists) return []
  if (!isUsableHistoryDir(dir)) {
    throw new Error(`the policy history directory ${dir} is a link, is not a directory, or is not owned by you; refusing to read policy history there`)
  }
  const entries: PolicyHistoryEntry[] = []
  for (const name of entryNames(dir).sort(newestFirst)) {
    const path = join(dir, name)
    let text: string
    try {
      if (lstatSync(path).size > 1024 * 1024) continue
      text = readFileSync(path, 'utf-8')
    } catch {
      continue
    }
    entries.push({ name, time: entryTime(name), text, path })
  }
  return entries
}

function isUsableHistoryDir(dir: string): boolean {
  try {
    const info = lstatSync(dir)
    return info.isDirectory() && !info.isSymbolicLink() && (typeof process.getuid !== 'function' || info.uid === process.getuid())
  } catch {
    return false
  }
}

function asObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

function pathsOf(top: Record<string, unknown>): Record<string, unknown> {
  const paths = top.paths
  return typeof paths === 'object' && paths !== null && !Array.isArray(paths) ? paths as Record<string, unknown> : {}
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

export function diffSummary(currentText: string | null, entryText: string): string {
  const entry = asObject(entryText)
  if (entry === null) return 'the saved copy is not a JSON object'
  if (currentText === null) {
    const top = Object.keys(entry).filter(key => key !== 'paths')
    const paths = Object.keys(pathsOf(entry))
    const parts: string[] = []
    if (top.length > 0) parts.push(`top-level ${top.join(', ')}`)
    if (paths.length > 0) parts.push(`paths ${paths.join(', ')}`)
    return parts.length > 0 ? `no .vajra.json now; the saved copy has ${parts.join('; ')}` : 'the saved copy is an empty policy'
  }
  const current = asObject(currentText)
  if (current === null) return 'the current .vajra.json is not valid JSON'
  const topChanged = [...new Set([...Object.keys(current), ...Object.keys(entry)])]
    .filter(key => key !== 'paths' && !sameJson(current[key], entry[key]))
  const currentPaths = pathsOf(current)
  const entryPaths = pathsOf(entry)
  const pathsChanged = [...new Set([...Object.keys(currentPaths), ...Object.keys(entryPaths)])]
    .filter(key => !sameJson(currentPaths[key], entryPaths[key]))
  const parts: string[] = []
  if (topChanged.length > 0) parts.push(`top-level ${topChanged.join(', ')}`)
  if (pathsChanged.length > 0) parts.push(`paths ${pathsChanged.join(', ')}`)
  return parts.length > 0 ? parts.join('; ') : 'no differences from the current .vajra.json'
}

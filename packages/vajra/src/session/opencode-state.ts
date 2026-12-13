import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, unlinkSync, writeFileSync, writeSync, type Stats } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { activityRoot, assertDirCreatable } from '../activity/log.js'
import { isOpenCodeServiceFile } from '../guard/agents.js'

export class OpencodeStateError extends Error {}

// Inside the sandbox, OpenCode's state folder is this persistent folder, owned by Vajra under its own state
// directory (the same base the activity record uses, so an XDG_STATE_HOME override moves both together).
// The folder on this machine is never mounted in the shell, so no background-service registration file or
// password of an outside server can appear there, whenever that server starts. The copy is seeded once, on
// first use, from the ordinary files of the host folder; after that the two folders are separate.
export function vajraOpencodeStateDir(env: { HOME?: string | undefined; XDG_STATE_HOME?: string | undefined }): string {
  return join(dirname(activityRoot(env as NodeJS.ProcessEnv)), 'opencode-state')
}

function seededMarkerPath(sourceDir: string): string {
  return `${sourceDir}.seeded`
}

// The real path of a path that may not exist yet: the nearest existing ancestor resolved, the missing tail kept.
export function realPathAnywhere(path: string): string {
  let existing = resolve(path)
  const rest: string[] = []
  for (;;) {
    try {
      return join(realpathSync(existing), ...rest.reverse())
    } catch {
      const parent = dirname(existing)
      if (parent === existing) return resolve(path)
      rest.push(existing.slice(parent.length + 1))
      existing = parent
    }
  }
}

// Names that are never copied from the host folder into the sandbox's copy: the background service's
// registration and handoff files (the password lives in them), and lock material, which describes the
// outside processes that made it and is recreated by whoever runs next. A top-level pty folder holds the
// outside server's terminal handoffs, so it stays outside too.
export function isOpencodeStateSeedExcluded(name: string, topLevel: boolean): boolean {
  if (isOpenCodeServiceFile(name)) return true
  if (name === 'locks' || name.endsWith('.lock')) return true
  if (name.includes('pty-handoff')) return true
  if (topLevel && name === 'pty') return true
  return false
}

export interface SeededOpencodeState {
  // Ordinary entries that could not be copied (and will be missing inside), bounded for display.
  skipped: string[]
  skippedCount: number
}

const MAX_SKIPPED_NAMES = 20
const MAX_SEED_DEPTH = 32

// Make Vajra's copy if it is not there, and seed it from the host folder the first time. Later calls only
// confirm the folder: the copy is the sandbox's own from then on, so a folder made on this machine after
// seeding never enters, and changes inside never reach the outside OpenCode. Two first runs at once are
// harmless: copying never overwrites a name that is already there.
export function ensureVajraOpencodeState(hostDir: string, sourceDir: string): SeededOpencodeState {
  const existedBefore = lstatOrNull(sourceDir) !== null
  ensurePrivateDirectory(dirname(sourceDir), 'Vajra\u2019s state directory')
  ensurePrivateDirectory(sourceDir, 'the private OpenCode state directory')
  const marker = seededMarkerPath(sourceDir)
  if (!existedBefore) {
    // The copy itself was removed, so a marker left beside it no longer proves a seeding happened.
    try { unlinkSync(marker) } catch {}
  }
  if (markerSeeded(marker)) return { skipped: [], skippedCount: 0 }

  const skipped: string[] = []
  let skippedCount = 0
  const noteSkipped = (rel: string): void => {
    skippedCount++
    if (skipped.length < MAX_SKIPPED_NAMES) skipped.push(rel)
  }
  seedFromHost(hostDir, sourceDir, noteSkipped, marker)
  // Seeding ran to completion, so it is done: entries it could not copy (a link, a socket, a file that
  // vanished mid-copy) are reported on this launch and stay missing, rather than re-warned on every
  // launch. A seeding killed before this point leaves no marker and is retried by the next launch.
  try {
    writeFileSync(marker, '', { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  return { skipped, skippedCount }
}

function markerSeeded(marker: string): boolean {
  const info = lstatOrNull(marker)
  return info !== null && info.isFile() && !info.isSymbolicLink()
}

function seedFromHost(hostDir: string, sourceDir: string, noteSkipped: (rel: string) => void, marker: string): void {
  let info: Stats
  try {
    info = lstatSync(hostDir)
  } catch {
    return // No state folder on this machine yet: the copy starts empty, and that is the seeding.
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    // A link or a file where the folder belongs: follow nothing, and say so through the skipped list.
    noteSkipped(hostDir.split(sep).at(-1) ?? hostDir)
    return
  }
  let hostRoot: string
  try {
    hostRoot = realpathSync(hostDir)
  } catch {
    noteSkipped(hostDir.split(sep).at(-1) ?? hostDir)
    return
  }
  copyDirectory(hostDir, sourceDir, '', 0, hostRoot, noteSkipped, marker)
}

function copyDirectory(srcDir: string, dstDir: string, rel: string, depth: number, hostRoot: string, noteSkipped: (rel: string) => void, marker: string): void {
  if (depth > MAX_SEED_DEPTH) {
    throw new OpencodeStateError(`refusing to copy OpenCode's state folder into Vajra's private copy: ${rel} is nested too deeply to copy safely. Move that folder aside, then run the command again`)
  }
  let names: string[]
  try {
    names = readdirSync(srcDir)
  } catch (error) {
    throw new OpencodeStateError(`cannot read OpenCode's state folder ${srcDir} to seed Vajra's private copy for the sandbox (${error instanceof Error ? error.message : String(error)}). Fix its permissions or remove it, then run the command again`)
  }
  names.sort()
  for (const name of names) {
    // Another first run seeding at the same time has finished: its copy stands, and copying on would
    // only race the session it is about to start.
    if (markerSeeded(marker)) return
    const relName = rel === '' ? name : `${rel}/${name}`
    if (isOpencodeStateSeedExcluded(name, depth === 0)) continue
    const src = join(srcDir, name)
    const dst = join(dstDir, name)
    let entry: Stats
    try {
      entry = lstatSync(src)
    } catch {
      noteSkipped(relName)
      continue
    }
    // A symbolic link is never followed, whatever it points at: the copy gets only OpenCode's own files.
    if (entry.isSymbolicLink()) {
      noteSkipped(relName)
      continue
    }
    if (entry.isDirectory()) {
      if (!ensureCopyDirectory(dst)) {
        noteSkipped(relName)
        continue
      }
      copyDirectory(src, dst, relName, depth + 1, hostRoot, noteSkipped, marker)
      continue
    }
    if (!entry.isFile()) {
      noteSkipped(relName)
      continue
    }
    if (existsSync(dst)) continue // Seeded already, or made inside by a session that beat this seeding.
    let real = ''
    try { real = realpathSync(src) } catch {}
    if (real !== hostRoot && !real.startsWith(`${hostRoot}${sep}`)) {
      noteSkipped(relName)
      continue
    }
    if (copyRegularFileNoFollow(src, dst) === false) noteSkipped(relName)
  }
}

function ensureCopyDirectory(path: string): boolean {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false
  }
  const info = lstatOrNull(path)
  if (info === null || info.isSymbolicLink() || !info.isDirectory()) return false
  try { chmodSync(path, 0o700) } catch { return false }
  return true
}

// Copy with O_NOFOLLOW on the source and O_EXCL on the destination, so a swapped-in link is refused and a
// name a racing seeder (or a racing session) already made is left alone. Returns false when neither applied.
function copyRegularFileNoFollow(src: string, dst: string): boolean {
  let inFd = -1
  let outFd = -1
  try {
    inFd = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW)
    if (!fstatSync(inFd).isFile()) return false
    try {
      outFd = openSync(dst, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EEXIST'
    }
    const buffer = Buffer.alloc(64 * 1024)
    for (;;) {
      const read = readSync(inFd, buffer, 0, buffer.length, null)
      if (read === 0) break
      let written = 0
      while (written < read) written += writeSync(outFd, buffer, written, read - written, null)
    }
    return true
  } catch {
    return false
  } finally {
    if (outFd >= 0) closeSync(outFd)
    if (inFd >= 0) closeSync(inFd)
  }
}

function ensurePrivateDirectory(path: string, what: string): void {
  const existing = lstatOrNull(path)
  if (existing?.isSymbolicLink()) {
    throw new OpencodeStateError(`refusing to use ${what} at ${path}: it is a symbolic link. Remove it so Vajra can make a private directory there`)
  }
  if (existing && !existing.isDirectory()) {
    throw new OpencodeStateError(`refusing to use ${what} at ${path}: it is not a directory. Remove it so Vajra can make a private directory there`)
  }
  try {
    assertDirCreatable(path, what.toLowerCase(), 'make it writable or point XDG_STATE_HOME at a writable directory, then run the command again')
  } catch (error) {
    throw new OpencodeStateError(error instanceof Error ? error.message : String(error))
  }
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new OpencodeStateError(`cannot create ${what.toLowerCase()} ${path} (${error instanceof Error ? error.message : String(error)}); make it writable or point XDG_STATE_HOME at a writable directory, then run the command again`)
  }
  const info = lstatSync(path)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new OpencodeStateError(`refusing to use ${what} at ${path}: it is not a real directory`)
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && info.uid !== uid) {
    throw new OpencodeStateError(`refusing to use ${what} at ${path}: it belongs to another user`)
  }
  chmodSync(path, 0o700)
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

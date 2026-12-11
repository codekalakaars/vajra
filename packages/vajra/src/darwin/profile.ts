import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { PermissionsConfig } from '@codekalakaars/vajra-sandbox'
import { literal, quote, subpath, SbplError } from './sbpl.js'

/**
 * The Seatbelt profile for one macOS session: Vajra's policy, written in the language `sandbox-exec` reads.
 *
 * What was measured on GitHub's macOS runners (scripts/macos/probe.sh, macOS 15 and 26) and is relied on here:
 *  - the LAST matching rule wins, so grants come first and every restriction (hidden paths, protected git
 *    files, names pinned read-only) comes after them;
 *  - paths are matched in their real, resolved form (`/var/...` is `/private/var/...`), so every path is
 *    canonical before it reaches this file;
 *  - writing, creating and deleting are separate operations (`file-write-data`, `file-write-create`,
 *    `file-write-unlink`), and renaming needs the last two;
 *  - a denied `file-read*` hides contents and the directory listing but not the name in the parent's listing;
 *    a denied `file-read-metadata` also makes `stat` fail;
 *  - network is denied by default; one loopback port can be allowed, and name resolution then fails, so a
 *    program must go through the proxy, which resolves names itself;
 *  - a sandboxed process cannot apply another profile.
 *
 * What it cannot do, unlike the Linux view: a path outside the grants is not made to disappear (a name can
 * still be seen in its parent's listing, and `stat` works unless it is denied below); there are no bind
 * mounts, so a file cannot be shown with different contents (git credentials cannot be scrubbed from the
 * repository's own config).
 */

export interface RightsFs {
  isDirectory(path: string): boolean
  exists(path: string): boolean
  /** Names directly inside a folder, with whether each is a symbolic link. */
  list(path: string): { name: string; symlink: boolean }[]
}

export const nodeRightsFs: RightsFs = {
  isDirectory(path) {
    try { return lstatSync(path).isDirectory() } catch { return false }
  },
  exists(path) {
    try { lstatSync(path); return true } catch { return false }
  },
  list(path) {
    return readdirSync(path).map(name => {
      let symlink = false
      try { symlink = lstatSync(join(path, name)).isSymbolicLink() } catch { /* gone since the listing */ }
      return { name, symlink }
    })
  },
}

export interface SeatbeltInput {
  /** The project's real path. */
  projectRoot: string
  config: PermissionsConfig
  /** From `planView`: the same data the Linux view is built from, so both platforms refuse and allow alike. */
  plan: {
    hidden: readonly string[]
    writable: readonly string[]
    creatable: readonly string[]
    protectedGit: readonly string[]
    gitConfigProtected: readonly string[]
  }
  /** Absolute real paths the command may read and run (system, PATH, toolchains, agent state read-only). */
  readExecute: readonly string[]
  /** Absolute real paths the command may read and write (private tmp, tool caches, agent state). */
  readWrite: readonly string[]
  /** Credential folders under home whose existence is hidden from `stat` too. */
  hiddenHome: readonly string[]
  /**
   * Restricted: the shell reaches the outside only through the session's egress proxy, whose Unix socket the
   * profile names, by way of a relay that listens on `relayPort` on loopback inside the sandbox (the same
   * design as the Linux network namespace, minus the namespace).
   */
  network: { mode: 'open' } | { mode: 'restricted'; relayPort: number; socketPath: string }
  /** The policy file name; the command may never write it, whatever else the project allows. */
  policyFile: string
  fs?: RightsFs
}

/** Places every macOS program needs to read and run. Missing ones are skipped by the caller's existence check. */
export const SYSTEM_READ_PATHS = ['/usr', '/bin', '/sbin', '/System', '/Library', '/private/etc', '/private/var/select', '/opt', '/Applications']

/**
 * Measured on macOS 26 (docs/macos.md): among rules for the SAME operation the last one wins, but a rule that
 * names a specific operation (`file-write-data`) beats a rule for its wildcard (`file-write*`) whatever the
 * order. The grants below name specific operations, so a restriction written as `file-write*` would lose to
 * them: the first run of the macOS tests had hidden paths writable and the policy file overwritten for exactly
 * this reason. Every restriction therefore names every specific operation as well as the wildcard.
 */
const WRITE_OPS = 'file-write-data file-write-create file-write-unlink file-write-mode file-write-times file-write-xattr file-write-flags file-write-owner file-write-setugid'
const READ_OPS = 'file-read-data file-read-metadata file-read-xattr'
/** Nothing may change here. */
export const NO_WRITE = `file-write* ${WRITE_OPS}`
/** Nothing may be read, seen or changed here. */
export const NO_ACCESS = `file-read* ${READ_OPS} ${NO_WRITE}`

const WRITE_DATA = 'file-write-data file-write-mode file-write-times file-write-xattr file-write-flags'
const CREATE = 'file-write-create'
const UNLINK = 'file-write-unlink'

function pattern(path: string, fs: RightsFs): string {
  return fs.isDirectory(path) ? subpath(path) : literal(path)
}

/** The same rights `planView` and Landlock give a project path: a folder's own rule, else the file's, else the default. */
function rightsFor(config: PermissionsConfig, rel: string, isDir: boolean) {
  const files = config.files ?? {}
  return files[isDir ? `${rel}/` : rel] ?? files[rel] ?? files[`${rel}/`] ?? config.default
}

export function buildSeatbeltProfile(input: SeatbeltInput): string {
  const fs = input.fs ?? nodeRightsFs
  const out: string[] = []
  const add = (line: string): void => { out.push(line) }
  const root = input.projectRoot

  add('(version 1)')
  add('(deny default)')
  // The baseline every BSD-style program needs: the dynamic linker, system libraries, sysctls, the basic
  // mach services, null and random devices. Measured: Node, Python and ls run under it with reads allowed.
  add('(import "/System/Library/Sandbox/Profiles/bsd.sb")')
  add('(allow process-exec*)')
  add('(allow process-fork)')
  // The command may signal itself and what it started, nothing else on the machine.
  add('(allow signal (target same-sandbox))')
  // `stat` works everywhere, which getcwd and realpath need to walk up to the project. Contents are
  // still denied outside the grants, and the credential folders below are denied this too.
  add('(allow file-read-metadata)')

  add('')
  add(';; read and run: the system, PATH, toolchains and agent state the policy names')
  for (const path of [...SYSTEM_READ_PATHS, ...input.readExecute]) if (fs.exists(path)) add(`(allow file-read* ${pattern(path, fs)})`)

  add('')
  add(';; Apple\'s command-line shims (git, python3, make) cache their lookups in the user temp directory; that one file name only')
  add('(allow file-read* file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db-[A-Za-z0-9]+$"))')

  add('')
  add(';; read and write: the private temp directory, tool caches, agent state')
  for (const path of input.readWrite) if (fs.exists(path)) add(`(allow file-read* file-write* ${pattern(path, fs)})`)

  add('')
  add(';; the project: readable; what may change comes from the rules below')
  add(`(allow file-read* ${subpath(root)})`)

  // Rights are added shallow first so a deeper rule can narrow what a shallower one gave.
  const writable = [...input.plan.writable].sort((a, b) => a.split('/').length - b.split('/').length)
  for (const rel of writable) {
    const absolute = join(root, rel)
    if (!fs.exists(absolute)) continue
    const isDir = fs.isDirectory(absolute)
    const rights = rightsFor(input.config, rel, isDir)
    const target = isDir ? subpath(absolute) : literal(absolute)
    if (rights.write) add(`(allow ${WRITE_DATA}${isDir ? ` ${CREATE}` : ''} ${target})`)
    if (rights.delete) add(`(allow ${UNLINK} ${target})`)
  }

  // A folder where new names may be made: everything made there is writable, and every name that exists
  // already stays read-only, which is exactly what the Linux view does by binding them back read-only.
  const pinned: string[] = []
  for (const rel of input.plan.creatable) {
    const folder = rel === '.' ? root : join(root, rel)
    if (!fs.exists(folder)) continue
    add(`(allow ${CREATE} ${WRITE_DATA} ${subpath(folder)})`)
    for (const entry of fs.list(folder)) {
      // A link is left alone, as in the view: replacing or removing one needs delete, which create does not give.
      if (!entry.symlink) pinned.push(join(folder, entry.name))
    }
  }
  for (const path of pinned) add(`(deny ${NO_WRITE} ${pattern(path, fs)})`)

  add('')
  add(';; network')
  if (input.network.mode === 'open') {
    add('(allow network*)')
  } else {
    // Two ways out and no others: the relay's loopback port, and the proxy's Unix socket the relay talks to.
    // A program resolves no names itself (name lookup is closed), so every connection goes through the proxy
    // and its allowlist. Servers may listen on loopback, but without a namespace the host's own loopback
    // services are the host's: connecting to any port but the relay's stays denied, so they are not reachable.
    add(`(allow network-outbound (remote ip "localhost:${Math.trunc(input.network.relayPort)}"))`)
    add(`(allow network-outbound (remote unix-socket (path-literal ${quote(input.network.socketPath)})))`)
    add('(allow network-bind (local ip "localhost:*"))')
    add('(allow network-inbound (local ip "localhost:*"))')
  }

  add('')
  add(';; restrictions come last: the last matching rule wins')
  for (const path of input.hiddenHome) add(`(deny ${NO_ACCESS} ${subpath(path)})`)
  for (const rel of input.plan.hidden) {
    const absolute = join(root, rel)
    add(`(deny ${NO_ACCESS} ${pattern(absolute, fs)})`)
  }
  for (const path of [...input.plan.protectedGit, ...input.plan.gitConfigProtected]) {
    // Git's control files and any config a hook or alias could redirect: readable, never writable.
    add(`(deny ${NO_WRITE} ${pattern(path.startsWith('/') ? path : join(root, path), fs)})`)
  }
  // The policy file decides the next session; the command must not be able to write its own rules.
  add(`(deny ${NO_WRITE} ${literal(join(root, input.policyFile))})`)
  return `${out.join('\n')}\n`
}

export { SbplError, quote }

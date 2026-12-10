import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatScrubCounts, GitConfigScrubError, scrubGitConfig, scrubGitIgnore, type ScrubCounts } from './git-config-scrub.js'

export { formatScrubCounts }

/**
 * The scrubbed copies of the git config files Vajra shows the confined shell.
 *
 * Each copy lives in a private directory (mode 0700, created uniquely with `mkdtemp` so a
 * pre-planted symlink is never followed, files mode 0600) outside the project and outside every
 * grant, and is bound read-only at the real file's path in the view. The copy's own host path is
 * not granted and not mounted: inside the shell only the real path exists, backed by the copy.
 * Landlock therefore keeps granting exactly the real paths it granted before, and the view and
 * the kernel still agree path for path. The directory is removed when the session ends.
 *
 * A file the scrubber cannot read refuses startup, naming the file and the opt-out flag. With
 * `--allow-unscrubbed-git-config` the real file is bound instead and one warning says so.
 */

export interface ScrubbedConfigMount {
  source: string
  dest: string
}

export class ScrubbedConfigError extends Error {}

const FLAG = '--allow-unscrubbed-git-config'

function refusal(dest: string, why: string): never {
  throw new ScrubbedConfigError(
    `refusing to start: cannot scrub the git config file "${dest}": ${why}. `
    + `Fix or remove the credential, or pass ${FLAG} to bind the real file unscrubbed (its credentials will be readable in the shell)`,
  )
}

export class ScrubbedConfigStore {
  readonly allowUnscrubbed: boolean
  /** Mounts registered so far, in registration order. */
  readonly mounts: ScrubbedConfigMount[] = []
  private readonly byDest = new Map<string, ScrubbedConfigMount>()
  private readonly counts: ScrubCounts = { urls: 0, headers: 0, keys: 0, credentialHelpers: 0, cookieFiles: 0 }
  private dir: string | null = null
  private counter = 0
  private cleaned = false
  /** True when the opt-out flag was given and at least one real config file was left unscrubbed. */
  sawUnscrubbed = false

  constructor(options: { allowUnscrubbed?: boolean } = {}) {
    this.allowUnscrubbed = options.allowUnscrubbed ?? false
  }

  /** The private directory holding the copies, created on first use. */
  get directory(): string | null {
    return this.dir
  }

  private ensureDir(): string {
    if (this.dir) return this.dir
    // Resolve the temporary root first, then let mkdtemp create one unique 0700 directory inside
    // it: creation never follows a symlink at the leaf, and an existing name is never reused.
    let base = tmpdir()
    try {
      base = realpathSync(base)
    } catch {
      base = '/tmp'
    }
    let baseInfo
    try {
      baseInfo = lstatSync(base)
    } catch {
      refusal(base, 'the temporary directory does not exist')
    }
    if (!baseInfo?.isDirectory() || baseInfo.isSymbolicLink()) refusal(base, 'the temporary directory is not a real directory')
    mkdirSync(base, { recursive: true })
    const created = mkdtempSync(join(base, 'vajra-gitconfig-'))
    chmodSync(created, 0o700)
    const info = lstatSync(created)
    if (!info.isDirectory() || info.isSymbolicLink()) refusal(created, 'the scrubbed-config directory is not a real directory')
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) refusal(created, 'the scrubbed-config directory is not owned by this user')
    this.dir = created
    return created
  }

  /**
   * Scrub the config file at `dest` (or the ignore file, for `kind: 'ignore'`) and record a
   * mount of the copy at that path. Returns the mount, or null when there is nothing to bind:
   * the file does not exist as a regular file, or the opt-out flag binds the real file instead.
   * The same destination registered twice returns the first mount.
   */
  register(destRaw: string, kind: 'config' | 'ignore' = 'config'): ScrubbedConfigMount | null {
    let dest = destRaw
    try {
      if (lstatSync(destRaw).isSymbolicLink()) dest = realpathSync(destRaw)
    } catch {
      return null
    }
    const existing = this.byDest.get(dest)
    if (existing) return existing

    let info
    try {
      info = statSync(dest)
    } catch {
      return null
    }
    if (!info.isFile()) return null

    if (this.allowUnscrubbed) {
      this.sawUnscrubbed = true
      return null
    }

    let bytes: Buffer
    try {
      bytes = readFileSync(dest)
    } catch (error) {
      refusal(dest, error instanceof Error ? error.message : String(error))
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes as Buffer)
    } catch {
      refusal(dest, 'the file is not valid UTF-8 text')
    }
    let scrubbed: string
    let counts: ScrubCounts
    try {
      const result = kind === 'ignore' ? scrubGitIgnore(text as string) : scrubGitConfig(text as string)
      scrubbed = result.text
      counts = result.counts
    } catch (error) {
      if (error instanceof GitConfigScrubError) refusal(dest, error.message)
      throw error
    }
    const dir = this.ensureDir()
    const name = `${kind === 'ignore' ? 'ignore' : 'config'}-${this.counter++}`
    const source = join(dir, name)
    try {
      writeFileSync(source, scrubbed as string, { mode: 0o600, flag: 'wx' })
      chmodSync(source, 0o600)
    } catch (error) {
      refusal(dest, error instanceof Error ? error.message : String(error))
    }
    this.counts.urls += (counts as ScrubCounts).urls
    this.counts.headers += (counts as ScrubCounts).headers
    this.counts.keys += (counts as ScrubCounts).keys
    this.counts.credentialHelpers += (counts as ScrubCounts).credentialHelpers
    this.counts.cookieFiles += (counts as ScrubCounts).cookieFiles
    const mount = { source, dest }
    this.byDest.set(dest, mount)
    this.mounts.push(mount)
    return mount
  }

  /** The aggregate counts line for startup messages, or null when nothing was removed. */
  summaryLine(): string | null {
    return formatScrubCounts(this.counts)
  }

  /** The warning line for an opt-out start that left a real config file visible, or null. */
  warningLine(): string | null {
    if (!this.allowUnscrubbed || !this.sawUnscrubbed) return null
    return `vajra: warning: ${FLAG}: git config files are bound unscrubbed; credentials in them (remote URL passwords and tokens, headers) are readable in the shell\n`
  }

  cleanup(): void {
    if (this.cleaned) return
    this.cleaned = true
    if (this.dir) rmSync(this.dir, { recursive: true, force: true })
    this.dir = null
  }
}

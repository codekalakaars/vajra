import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { arch as osArch, hostname as osHostname, homedir, release as osRelease, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Command, InvalidArgumentError } from 'commander'
import type { SandboxCapabilities } from '@codekalakaars/vajra-sandbox'
import { currentCapabilities } from '../guard/enforcement.js'
import { collectDoctorReport, doctorOneLine, type DoctorReportData } from './doctor.js'
import { sanitizedEnv } from './doctor-checks.js'
import { redactEmbeddedSecrets } from '../activity/events.js'
import { activityRoot, listSessions } from '../activity/log.js'
import { probeCgroup, type CgroupProbe } from '../session/cgroup.js'
import { resolveEffectiveLimits } from '../guard/limits-policy.js'
import { freeDiskBytes } from '../session/guardrails.js'
import { bwrapRefusalMessage, resolveBubblewrap } from '../view/bwrap-resolution.js'
import { formatSize } from '../activity/retention.js'
import { userConfigPath } from '../guard/user-config.js'
import { resolveProject, canonicalHome } from './project-root.js'
import { loadLaunchPolicy, type LaunchPolicyResolution } from './session-launch.js'
import { briefSafe, displaySafe } from './display.js'

/**
 * `vajra bugreport`: one Markdown support bundle a developer can read, trim
 * and attach to a GitHub issue.
 *
 * Privacy is the point of this command, so it is built in layers and the
 * last layer runs over the whole finished text, not over the parts:
 *
 * - Nothing here prints a file's contents or an environment variable's
 *   value: system facts are read one by one, the project policy contributes
 *   only its source, the keys it writes and the enum modes (never its
 *   values), and the session part is `vajra activity export`'s own
 *   Markdown, whose command lines are redacted again by that machinery.
 * - The doctor rows are gathered by the same collector `vajra doctor`
 *   runs, with its session-starting probes skipped (see
 *   `collectDoctorReport`), so gathering a bundle starts no session and
 *   dials nothing. The skipped rows say so in the file.
 * - `redactBugreportText` then scrubs the assembled text as a whole: the
 *   project path becomes `<project>`, the home directory becomes `~`,
 *   the user and host names are replaced, values of environment variables
 *   whose names look private (and long private-looking values generally)
 *   are replaced wherever they appear, values of the same kinds collected
 *   from the policy file are replaced too, well-known credential shapes
 *   and `name=value` pairs are redacted, URL passwords are removed, and
 *   terminal escapes become visible `\xNN` text.
 * - Every part that cannot be gathered becomes one plain note in the file
 *   naming what is missing and why, in one line — never a stack trace.
 *   The command still writes the file and exits 0; only a failure to
 *   write the file itself is a failure of the command.
 *
 * The file is hard-capped (the session summary has its own smaller cap),
 * and a cut says so in the file. It is written mode `0600`, never through
 * a symbolic link and never over an existing file: the same writer
 * `vajra activity export --output` uses, with no force option.
 */

export const BUGREPORT_USAGE = 'Usage: vajra bugreport [--session <session>] [--output <file>] [--json]'

/** The whole report in bytes. Past it, the end of the file is cut and the note at the cut says so. */
export const BUGREPORT_MAX_BYTES = 256 * 1024

/** The session summary inside the report, in bytes: a session can record far more than a bug report should carry. */
export const BUGREPORT_SESSION_MAX_BYTES = 64 * 1024

/** The three reminder lines printed after the path. Kept together so the wording lives in one place. */
export const BUGREPORT_REMINDER: readonly string[] = [
  'Before sharing: read the file first.',
  'It was scrubbed for paths, names and values that look private, but remove anything private to you.',
  'Then attach it to the GitHub issue.',
]

const SECRET_NAME = /(?:token|secret|passw(?:or)?d|passwd|passphrase|api[-_]?key|apikey|access[-_]?key|private[-_]?key|authorization|credential|bearer|cookie)/i
// The provider shapes the activity record redacts (`activity/events.ts`); copied here because events.ts does not export the pattern.
const KNOWN_TOKEN_SHAPE = /(?:sk-[A-Za-z0-9_-]{8,}|gh[pos]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|npm_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)/
// Names so common that replacing them would mangle every sentence without hiding anyone in particular; a home path is still replaced whole.
const GENERIC_NAMES = new Set(['user', 'root', 'admin', 'test', 'ubuntu', 'debian', 'home', 'localhost', 'host', 'you'])
// Environment values that are switches, not values anyone could reuse; replacing the word everywhere would only corrupt the report.
const TRIVIAL_VALUES = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', '1', '0', 'none'])
// Absolute environment values under these are the machine's own layout, not the developer's.
const SYSTEM_PATH_PREFIXES = ['/usr/', '/etc/', '/bin/', '/sbin/', '/lib/', '/opt/', '/var/', '/proc/', '/sys/', '/dev/', '/run/', '/boot/']

/** One line of an error made safe for the report: no stack trace, no raw control characters, bounded length. */
function noteLine(error: unknown): string {
  return doctorOneLine(error instanceof Error ? error.message : String(error), 240)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A long string with the shape of a generated value rather than a word or a path. */
function looksGeneratedValue(value: string): boolean {
  return /^[A-Za-z0-9_\-.+/=]{16,}$/.test(value) && /[A-Za-z]/.test(value) && /[0-9]/.test(value)
}

function isSystemPath(value: string): boolean {
  return SYSTEM_PATH_PREFIXES.some(prefix => value.startsWith(prefix))
}

/**
 * Environment values that must not appear anywhere in the report: the value
 * of every variable whose name looks private, every long generated-looking
 * value, and every non-system absolute path a variable names (including each
 * entry of a `:`-list such as `PATH`). Trivial switch values are left alone,
 * because replacing the word `true` everywhere would corrupt the report
 * without hiding anything.
 */
export function envSecretLiterals(env: Readonly<Record<string, string | undefined>>): string[] {
  const out: string[] = []
  const push = (value: string): void => {
    if (value.length >= 4 && !TRIVIAL_VALUES.has(value.toLowerCase())) out.push(value)
  }
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value === '') continue
    if (SECRET_NAME.test(name)) push(value)
    if (looksGeneratedValue(value)) push(value)
    for (const part of value.split(/\s+/)) {
      if (part !== value && looksGeneratedValue(part)) push(part)
    }
    if (isAbsolute(value) && value.length >= 8 && !isSystemPath(value)) push(value)
    if (value.includes(':')) {
      for (const part of value.split(':')) {
        if (isAbsolute(part) && part.length >= 8 && !isSystemPath(part)) push(part)
      }
    }
  }
  return [...new Set(out)]
}

/**
 * Private-looking strings written in the project policy file: generated
 * values, known credential shapes, and long values under private-looking
 * names. Collected from the raw file (best effort; an unreadable or invalid
 * file contributes nothing) so that even a refusal message quoting the file
 * cannot carry one into the report. Ordinary policy values are not
 * collected: the report never prints them in the first place, and a normal
 * host or folder name in them is useful context, not a value to hide.
 */
export function policySecretLiterals(projectRoot: string | null): string[] {
  const raw = readPolicyRaw(projectRoot)
  if (raw === null) return []
  const out: string[] = []
  const consider = (value: string): void => {
    if (KNOWN_TOKEN_SHAPE.test(value) || looksGeneratedValue(value)) out.push(value)
    else if (SECRET_NAME.test(value) && value.length >= 12 && /[0-9]/.test(value)) out.push(value)
    else if (value.length >= 24 && /^[A-Za-z0-9_\-.+/=]+$/.test(value) && /[0-9]/.test(value)) out.push(value)
  }
  const walk = (value: unknown): void => {
    if (typeof value === 'string') consider(value)
    else if (Array.isArray(value)) for (const entry of value) walk(entry)
    else if (value !== null && typeof value === 'object') {
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        consider(key)
        walk(entry)
      }
    }
  }
  walk(raw)
  return [...new Set(out)]
}

function readPolicyRaw(projectRoot: string | null): Record<string, unknown> | null {
  if (projectRoot === null) return null
  const file = join(projectRoot, '.vajra.json')
  try {
    const info = lstatSync(file)
    // A link is never followed for the scrub list either; the policy loader
    // reports what it makes of the file, and its message is scrubbed below.
    if (info.isSymbolicLink() || !info.isFile() || info.size > 1024 * 1024) return null
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

/** What the report may replace, everywhere in the finished text. Lists are built by the builder; the final pass is the only place they are applied. */
export interface BugreportScrub {
  /** Replaced with `<project>`: the current project and the included session's project. */
  projectPaths: string[]
  /** Replaced with `~`: every spelling of the home directory. */
  homePaths: string[]
  /** Absolute roots outside home (state, config, data, runtime) replaced with `<redacted-path>`. */
  roots: string[]
  /** Replaced with `<user>` on a name boundary. */
  usernames: string[]
  /** Replaced with `<host>` on a name boundary. */
  hostnames: string[]
  /** Exact private values (environment, policy file) replaced with `<redacted>`. */
  literals: string[]
}

function personalNames(env: NodeJS.ProcessEnv, home: string | null): { usernames: string[]; hostnames: string[] } {
  const usernames = new Set<string>()
  for (const candidate of [env.USER, env.LOGNAME, home === null ? undefined : basename(home)]) {
    if (candidate !== undefined && candidate !== '') usernames.add(candidate)
  }
  try {
    const fromOs = userInfo().username
    if (fromOs !== '') usernames.add(fromOs)
  } catch { /* no password entry to ask; the environment spellings above still apply */ }
  const hostnames = new Set<string>()
  for (const candidate of [env.HOSTNAME, safeHostname()]) {
    if (candidate !== undefined && candidate !== null && candidate !== '') hostnames.add(candidate)
  }
  return { usernames: [...usernames], hostnames: [...hostnames] }
}

function safeHostname(): string | null {
  try {
    return osHostname()
  } catch {
    return null
  }
}

/** Every spelling of home: the environment's, its canonical form, and this process's own. */
function homeSpellings(env: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>()
  const raw = env.HOME
  if (raw !== undefined && raw !== '' && raw !== '/') out.add(raw)
  try {
    const canonical = canonicalHome(env)
    if (canonical !== '/') out.add(canonical)
  } catch { /* the raw spelling above still applies */ }
  try {
    const fromOs = homedir()
    if (fromOs !== '' && fromOs !== '/') out.add(fromOs)
  } catch { /* as above */ }
  return [...out]
}

/**
 * `name<separator>value` pairs whose value looks generated: redacted whole,
 * keeping the name. A plain word of a few letters after a hyphen is left
 * readable, so ordinary hyphenated prose in the gathered text survives;
 * `redactEmbeddedSecrets` underneath covers the `name=value` forms.
 */
function redactNamedValues(text: string): string {
  return text.replace(/\b(token|secret|password|passwd|passphrase|api[-_]?key|apikey|access[-_]?key|private[-_]?key|credential|authorization|bearer|cookie)([-_=:]+|\s+)([^\s"',}\]|<>]{4,})/gi, (whole, name: string, separator: string, value: string) => {
    const bare = value.replace(/[.\])]+$/, '')
    const keep = bare.length < 8 && !/[0-9]/.test(bare) && !/[-_./]/.test(bare) && name.toLowerCase() !== 'bearer'
    return keep ? whole : `${name}${separator}<redacted>`
  })
}

/** Control characters made visible, newlines kept: the report is Markdown to read in a terminal and on GitHub, so a stray escape must show as text, never act. */
function escapeControls(text: string): string {
  const normalised = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  let out = ''
  for (const ch of normalised) {
    const code = ch.codePointAt(0) as number
    if (ch === '\n' || ch === '\t') out += ch
    else if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) out += `\\x${code.toString(16).padStart(2, '0')}`
    else if ((code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff) out += `\\u${code.toString(16).padStart(4, '0')}`
    else out += ch
  }
  return out
}

/**
 * The final privacy pass over the whole assembled report. Order matters:
 * the project path goes before the home directory (a project inside home
 * would otherwise survive as `~/<folder>`), exact private values go before
 * the pattern redaction, and visible escapes come last so nothing the
 * earlier steps leave behind can act on a terminal.
 */
export function redactBugreportText(text: string, scrub: BugreportScrub): string {
  let out = text
  const longestFirst = (values: string[]): string[] => [...new Set(values)].filter(value => value.length > 1).sort((a, b) => b.length - a.length)
  for (const path of longestFirst(scrub.projectPaths)) out = out.split(path).join('<project>')
  for (const path of longestFirst(scrub.homePaths)) out = out.split(path).join('~')
  for (const root of longestFirst(scrub.roots)) out = out.split(root).join('<redacted-path>')
  for (const literal of longestFirst(scrub.literals)) out = out.split(literal).join('<redacted>')
  // Below three characters a name is more likely to be ordinary text than an identifier (the home path itself is replaced whole above), so it is left alone.
  for (const name of longestFirst(scrub.usernames)) {
    if (name.length < 3 || GENERIC_NAMES.has(name.toLowerCase())) continue
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`, 'g'), '<user>')
  }
  for (const name of longestFirst(scrub.hostnames)) {
    if (name.length < 3 || GENERIC_NAMES.has(name.toLowerCase())) continue
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`, 'g'), '<host>')
  }
  // Passwords inside URLs (`scheme://user:value@host`): the password never belongs in a report.
  // The scheme is bounded: an unbounded one backtracks at every position of a long unbroken run
  // (a capped session summary can be one 64 KiB word), which took seconds on such a run.
  out = out.replace(/([a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@|]+:)[^/\s@|]+@/gi, '$1<redacted>@')
  out = redactNamedValues(out)
  out = redactEmbeddedSecrets(out)
  // A long unbroken run mixing letters and digits is a generated value, whatever named it.
  out = out.replace(/[A-Za-z0-9_-]{40,}/g, run => (/[A-Za-z]/.test(run) && /[0-9]/.test(run) ? '<redacted>' : run))
  return escapeControls(out)
}

/** Cut `text` to a byte cap, saying so inside the text. The finished text (note included) is at most `maxBytes`. */
export function capBugreportText(text: string, maxBytes: number, note: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf-8') <= maxBytes) return { text, truncated: false }
  const budget = Math.max(0, maxBytes - Buffer.byteLength(note, 'utf-8') - 2)
  let cut = Buffer.from(text, 'utf-8').subarray(0, budget).toString('utf-8')
  // A cut through a multi-byte character decodes as replacement characters; drop them rather than print them.
  while (cut.endsWith('�')) cut = cut.slice(0, -1)
  return { text: `${cut}\n${note}\n`, truncated: true }
}

/** The interpreter's kernel line parts, from `/etc/os-release`: only `ID` and `VERSION_ID`, never the rest of the file. */
export interface OsRelease {
  id?: string
  versionId?: string
}

/** Read just the `ID`/`VERSION_ID` lines of an os-release file; anything else in it is not this command's business. */
export function parseOsRelease(content: string): OsRelease {
  const out: OsRelease = {}
  for (const line of content.split('\n')) {
    const match = /^(ID|VERSION_ID)=(.*)$/.exec(line.trim())
    if (match === null) continue
    let value = (match[2] ?? '').trim()
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) value = value.slice(1, -1)
    const cleaned = doctorOneLine(value, 64)
    if (cleaned === '') continue
    if (match[1] === 'ID') out.id = cleaned
    else out.versionId = cleaned
  }
  return out
}

function defaultOsRelease(): OsRelease {
  return parseOsRelease(readFileSync('/etc/os-release', 'utf-8'))
}

export interface BubblewrapVersion {
  version: string | null
  /** Where the `bwrap` that answered lives; scrubbed with everything else in the report. */
  path: string | null
  note: string | null
}

export interface BubblewrapVersionOptions {
  /** The project the report is gathered in, when known: a candidate inside it is refused, never run even for `--version`. */
  projectRoot?: string | null
  /** The directory gathering happens in, when `projectRoot` is not given; the current project is resolved from it as `vajra why` resolves its own. */
  cwd?: string
  /** Test seam: the system candidate paths resolution tries before `PATH`. */
  systemPaths?: readonly string[]
}

/**
 * `bwrap --version`, first line only, with display variables removed and a
 * short deadline, like the doctor probes. The program run is the one
 * resolved safely (`view/bwrap-resolution.ts`) — a repository's own `bwrap`
 * first on PATH is refused or skipped for the system one, and a refusal is
 * reported as a note naming the candidate, never executed to ask its version.
 */
export function bubblewrapVersion(env: NodeJS.ProcessEnv, options: BubblewrapVersionOptions = {}): BubblewrapVersion {
  const resolution = resolveBubblewrap({
    env,
    projectRoot: options.projectRoot !== undefined ? options.projectRoot : (() => { try { return resolveProject({ env, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) }).projectRoot } catch { return null } })(),
    ...(options.systemPaths !== undefined ? { systemPaths: options.systemPaths } : {}),
  })
  const path = resolution.path
  if (path === null) {
    return resolution.rejected.length > 0
      ? { version: null, path: null, note: bwrapRefusalMessage(resolution) }
      : { version: null, path: null, note: 'bwrap was not found on PATH or in the system locations' }
  }
  const run = spawnSync(path, ['--version'], { encoding: 'utf-8', timeout: 5_000, input: '', env: sanitizedEnv(env) })
  if (run.error !== undefined) return { version: null, path, note: `bwrap --version could not be run (${doctorOneLine(run.error.message, 120)})` }
  if (run.status !== 0) return { version: null, path, note: `bwrap --version exited ${run.status ?? 'with an error'}` }
  const version = doctorOneLine((typeof run.stdout === 'string' ? run.stdout : '').split('\n')[0] ?? '', 120)
  if (version === '') return { version: null, path, note: 'bwrap --version gave no version line' }
  return { version, path, note: null }
}

function readPackageVersion(): string {
  // `dist/cli/bugreport.js` sits two levels below the package root, as in session-program.ts.
  try {
    const fromHere = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json')
    const pkg = JSON.parse(readFileSync(fromHere, 'utf-8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** `vajra-bugreport-YYYYMMDD-HHMMSSmmm.md`: sortable by time, and the milliseconds keep two bundles in one second apart. */
export function defaultBugreportFilename(now: Date = new Date()): string {
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}${pad(now.getMilliseconds(), 3)}`
  return `vajra-bugreport-${stamp}.md`
}

export interface BugreportBuildOptions {
  env?: NodeJS.ProcessEnv
  cwd?: string
  now?: Date
  /** The session to include; undefined means the last recorded session when one exists. */
  session?: string
  // Test seams: each stands in for gathering that part, exactly as the doctor checks take seams.
  doctorReport?: () => Promise<DoctorReportData>
  capabilities?: () => SandboxCapabilities
  vajraVersion?: string
  nodeVersion?: string
  kernelRelease?: string
  arch?: string
  osRelease?: () => OsRelease
  bubblewrap?: () => BubblewrapVersion
  cgroupProbe?: () => CgroupProbe
  policyResolution?: (projectRoot: string) => LaunchPolicyResolution
  sessionMarkdown?: (selector: string, root: string) => Promise<{ markdown: string; project: string | null }>
  hostname?: string
}

export interface BugreportResult {
  content: string
  /** Whether a session summary is in the file (false when there was none to include, or it could not be read). */
  sessionIncluded: boolean
  /** Whether anything was cut by a size cap (the session cap, or the cap on the whole file). */
  truncated: boolean
}

function bullet(label: string, value: string | null, missingNote: string): string {
  return value === null ? `- ${label}: could not be gathered (${missingNote})` : `- ${label}: ${value}`
}

/**
 * Assemble the report. Never throws for a part that cannot be gathered:
 * that part becomes a note in the file and the rest is still written.
 */
export async function buildBugreport(options: BugreportBuildOptions = {}): Promise<BugreportResult> {
  const env: NodeJS.ProcessEnv = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const now = options.now ?? new Date()
  const scrub: BugreportScrub = {
    projectPaths: [],
    homePaths: homeSpellings(env),
    roots: [],
    usernames: [],
    hostnames: [],
    literals: envSecretLiterals(env),
  }
  for (const root of [env.XDG_STATE_HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_RUNTIME_DIR, activityRoot(env), userConfigPath(env)]) {
    if (root !== undefined && root !== '' && isAbsolute(root) && root.length >= 4) scrub.roots.push(root)
  }
  const names = personalNames(env, env.HOME !== undefined && env.HOME !== '' ? resolve(env.HOME) : null)
  scrub.usernames.push(...names.usernames)
  scrub.hostnames.push(...names.hostnames, ...(options.hostname !== undefined ? [options.hostname] : []))

  const lines: string[] = []
  lines.push('# Vajra bug report', '')
  lines.push(`Generated ${now.toISOString()} by \`vajra bugreport\`. Read this file before sharing it.`, '')
  lines.push('Your home directory is replaced with `~`, the project path with `<project>`, and your user and host names with placeholders; values that look private are replaced with `<redacted>`. No file contents are included. Parts that could not be gathered say so in place.', '')

  // --------------------------------------------------------------- system
  lines.push('## System', '')
  const plain = (label: string, gather: () => string | null): void => {
    try {
      lines.push(bullet(label, gather(), 'see the note in the doctor rows below'))
    } catch (error) {
      lines.push(`- ${label}: could not be gathered (${noteLine(error)})`)
    }
  }
  lines.push(`- Vajra version: ${doctorOneLine(options.vajraVersion ?? readPackageVersion(), 64)}`)
  plain('Node version', () => options.nodeVersion ?? process.version)
  plain('Kernel', () => options.kernelRelease ?? osRelease())
  try {
    const os = (options.osRelease ?? defaultOsRelease)()
    const distro = [os.id, os.versionId].filter(part => part !== undefined && part !== '').join(' ')
    lines.push(distro === '' ? '- Distro (os-release ID/VERSION_ID): could not be gathered (no ID or VERSION_ID line was found)' : `- Distro (os-release ID/VERSION_ID): ${doctorOneLine(distro, 96)}`)
  } catch (error) {
    lines.push(`- Distro (os-release ID/VERSION_ID): could not be gathered (${noteLine(error)})`)
  }
  plain('Architecture', () => options.arch ?? osArch())
  try {
    const caps = (options.capabilities ?? (() => currentCapabilities(env)))()
    lines.push(caps.abi !== undefined ? `- Landlock ABI: ${caps.abi}` : '- Landlock ABI: could not be gathered (the kernel reported none)')
  } catch (error) {
    lines.push(`- Landlock ABI: could not be gathered (${noteLine(error)})`)
  }
  try {
    const bwrap = (options.bubblewrap ?? (() => bubblewrapVersion(env, { cwd })))()
    lines.push(bwrap.version !== null
      ? `- Bubblewrap version: ${bwrap.version}${bwrap.path !== null ? ` (${bwrap.path})` : ''}`
      : `- Bubblewrap version: could not be gathered (${bwrap.note ?? 'no version line'})`)
  } catch (error) {
    lines.push(`- Bubblewrap version: could not be gathered (${noteLine(error)})`)
  }
  try {
    const probe = (options.cgroupProbe ?? (() => probeCgroup()))()
    lines.push(probe.available
      ? '- cgroup v2 delegation: yes'
      : `- cgroup v2 delegation: no${probe.reason !== null && probe.reason !== '' ? ` (${doctorOneLine(probe.reason, 200)})` : ''}`)
  } catch (error) {
    lines.push(`- cgroup v2 delegation: could not be gathered (${noteLine(error)})`)
  }
  lines.push('')

  // --------------------------------------------------------------- doctor
  lines.push('## Doctor', '')
  lines.push('The rows `vajra doctor --json` prints, gathered by the same code without starting a session: the Restricted and Recording rows are marked skipped here because probing them would start one (run `vajra doctor` for those rows).', '')
  try {
    const report = await (options.doctorReport ?? (() => collectDoctorReport({ sessionProbes: false })))()
    lines.push(`- Ready: ${report.checklist.ready ? 'yes' : 'no'}; enforced: ${report.caps.filesystem === 'enforced' ? 'yes' : 'no'}`, '')
    for (const row of report.checklist.rows) {
      lines.push(`- **${doctorOneLine(row.name, 120)}** (\`${doctorOneLine(row.id, 200)}\`) — ${row.status}: ${doctorOneLine(row.text, 2000) || '(no text)'}`)
      if (row.detail !== null && row.detail !== '') lines.push(`  - Detail: ${doctorOneLine(row.detail, 2000)}`)
      if (row.fix !== null && row.fix !== '') lines.push(`  - Fix: ${doctorOneLine(row.fix, 2000)}`)
      if (Object.keys(row.data).length > 0) {
        lines.push('', '  ```json', JSON.stringify(row.data, null, 2).split('\n').map(dataLine => `  ${dataLine}`).join('\n'), '  ```', '')
      }
    }
    if (report.problems.length > 0) {
      lines.push('### Doctor problems', '')
      for (const problem of report.problems) {
        const remedy = problem.fix?.title ?? problem.manual ?? null
        lines.push(`- \`${doctorOneLine(problem.id, 200)}\`: ${doctorOneLine(problem.message, 2000)}${remedy !== null && remedy !== '' ? ` Fix: ${doctorOneLine(remedy, 2000)}` : ''}`)
      }
      lines.push('')
    }
  } catch (error) {
    lines.push(`- Doctor rows: could not be gathered (${noteLine(error)})`, '')
  }

  // --------------------------------------------------------------- policy
  lines.push('## Policy and limits', '')
  lines.push('The effective policy for the current project (its source and modes only — no policy values are included), then the effective session limits and where each came from.', '')
  let projectRoot: string | null = null
  let projectNote: string | null = null
  try {
    projectRoot = resolveProject({ env, cwd }).projectRoot
  } catch (error) {
    projectNote = noteLine(error)
  }
  if (projectRoot === null) {
    lines.push(`- Project: could not be determined (${projectNote ?? 'the current directory is not a usable project'})`)
    lines.push('- Effective policy and limits: could not be gathered for this directory. The doctor rows above still report the standing overload guard and limits from your configuration and the built-in defaults.')
  } else {
    scrub.projectPaths.push(projectRoot)
    try { scrub.projectPaths.push(realpathSync(projectRoot)) } catch { /* the resolved spelling above already applies */ }
    scrub.literals.push(...policySecretLiterals(projectRoot))
    lines.push('- Project: `<project>`')
    const policyFile = join(projectRoot, '.vajra.json')
    let hasPolicyFile = false
    try {
      const info = lstatSync(policyFile)
      hasPolicyFile = info.isFile() || info.isSymbolicLink()
    } catch { hasPolicyFile = false }
    let resolution: LaunchPolicyResolution | null = null
    let resolutionNote: string | null = null
    try {
      resolution = (options.policyResolution ?? ((root: string) => loadLaunchPolicy(root)))(projectRoot)
    } catch (error) {
      resolutionNote = noteLine(error)
    }
    if (resolution === null) {
      lines.push(hasPolicyFile
        ? `- Effective policy source: a \`.vajra.json\` is present in the project but could not be loaded, so its effective policy and limits could not be gathered (${resolutionNote ?? 'unknown reason'})`
        : `- Effective policy source: no \`.vajra.json\` is present, and the in-memory preset could not be determined (${resolutionNote ?? 'unknown reason'})`)
      lines.push('- Effective limits: could not be gathered with the policy. The doctor rows above still report the standing overload guard and limits.')
    } else {
      const presetLine = resolution.user?.preset !== undefined && resolution.user.presetSource !== undefined
        ? ` (preset from your configuration: ${resolution.user.presetSource})`
        : ''
      lines.push(hasPolicyFile
        ? '- Effective policy source: `.vajra.json` (the project file)'
        : `- Effective policy source: the ${resolution.effectivePreset} preset in memory (no \`.vajra.json\` here; nothing was written)${presetLine}`)
      if (hasPolicyFile) {
        const raw = readPolicyRaw(projectRoot)
        const keys = raw === null ? [] : Object.keys(raw).filter(key => key !== 'version')
        lines.push(keys.length > 0
          ? `- Keys written in \`.vajra.json\`: ${keys.map(key => doctorOneLine(key, 64)).join(', ')} (values are not included)`
          : '- Keys written in `.vajra.json`: none beyond `version` (values are not included)')
      }
      lines.push(`- Network mode (effective): ${resolution.policy.network.mode}`)
      lines.push(`- Git mode (effective): ${resolution.policy.git}`)
      lines.push(`- Environment mode (effective): ${resolution.policy.env.mode}`)
      for (const floorLine of resolution.floorLines) {
        const cleaned = doctorOneLine(floorLine.replace(/^vajra:\s*/, ''), 300)
        if (cleaned !== '') lines.push(`- Configuration floor: ${cleaned}`)
      }
      try {
        const freeBytes = freeDiskBytes(projectRoot)
        const resolved = resolveEffectiveLimits({ configured: resolution.limits, configuredSources: resolution.limitSources, freeBytes })
        lines.push(resolved.maxDiskDisabled
          ? `- Disk growth limit: disabled (source: disabled; origin: ${resolved.maxDiskSource})`
          : `- Disk growth limit: ${formatSize(resolved.maxDiskBytes as number)} (${resolved.maxDiskBytes} bytes) (source: ${resolved.maxDiskSource})`)
        lines.push(`- Session process limit: ${resolved.maxProcesses ?? 'no limit'} (source: ${resolved.maxProcessesSource})`)
      } catch (error) {
        lines.push(`- Effective limits: could not be gathered (${noteLine(error)})`)
      }
      const overload = resolution.overload
      lines.push(`- Overload guard (effective): ${overload.enabled === false ? 'off' : 'on'}; session memory ${overload.maxMemoryBytes !== undefined ? `${formatSize(overload.maxMemoryBytes)} (${overload.maxMemoryBytes} bytes)` : 'no limit'}; session cpu ${overload.maxCpuCores !== undefined ? `${overload.maxCpuCores} cores` : 'no limit'}; grace ${overload.graceSeconds ?? 60}s`)
    }
  }
  lines.push('')

  // --------------------------------------------------------------- session
  lines.push('## Session', '')
  let sessionIncluded = false
  let sessionTruncated = false
  const selector = options.session ?? 'last'
  const namedSession = options.session !== undefined
  try {
    const root = activityRoot(env)
    const sessions = listSessions(root)
    if (sessions.length === 0) {
      lines.push(namedSession
        ? `- Session summary: could not be included: no recorded sessions yet (looked for \`${doctorOneLine(selector, 120)}\`).`
        : '- Session summary: none included because no session has been recorded yet. After a session has run, pass `--session <id|name|last>` to include one.')
    } else {
      try {
        const render = options.sessionMarkdown ?? (async (chosen: string, sessionRoot: string) => {
          // Loaded only here, as `vajra activity export` loads its renderer: a bundle with no session to include never needs it.
          const { loadForExport, renderExport } = await import('../activity/export.js')
          const loaded = loadForExport(chosen, sessionRoot)
          return { markdown: renderExport(loaded, 'md'), project: loaded.session.meta.project }
        })
        const rendered = await render(selector, root)
        if (rendered.project !== null && rendered.project !== '') scrub.projectPaths.push(rendered.project)
        const capped = capBugreportText(rendered.markdown, BUGREPORT_SESSION_MAX_BYTES, `> Session summary truncated: it exceeded the ${BUGREPORT_SESSION_MAX_BYTES}-byte cap for this section, so the rest of it is not in this report. Run \`vajra activity export ${doctorOneLine(selector, 120)}\` for the full session report.`)
        sessionTruncated = capped.truncated
        sessionIncluded = true
        lines.push(`Session \`${doctorOneLine(selector, 120)}\` as \`vajra activity export\` renders it (commands redacted, recorded text escaped):`, '')
        lines.push(capped.text)
      } catch (error) {
        lines.push(`- Session summary: could not be included for \`${doctorOneLine(selector, 120)}\` (${noteLine(error)}). Run \`vajra activity\` to list recorded sessions.`)
      }
    }
  } catch (error) {
    lines.push(`- Session summary: could not be gathered (${noteLine(error)}).`)
  }

  const raw = `${lines.join('\n')}\n`
  const redacted = redactBugreportText(raw, scrub)
  const cappedWhole = capBugreportText(redacted, BUGREPORT_MAX_BYTES, `> Bug report truncated: it exceeded the ${BUGREPORT_MAX_BYTES}-byte hard cap, so the end of this report (including any session summary there) is not included. Re-run \`vajra bugreport\` in a quieter project, or \`vajra doctor --json\` and \`vajra activity export\` separately, for the parts.`)
  return { content: cappedWhole.text, sessionIncluded, truncated: sessionTruncated || cappedWhole.truncated }
}

/** Write the bundle. A refusal to overwrite or follow a link is the writer's, unchanged from `vajra activity export --output`. */
async function runBugreport(options: { session?: string; output?: string; json?: boolean }): Promise<void> {
  if (options.session !== undefined && options.session.trim() === '') throw new InvalidArgumentError('--session needs a session id, a session name or "last"')
  if (options.output !== undefined && options.output === '') throw new InvalidArgumentError('give --output <file> a file to write')
  const result = await buildBugreport({ ...(options.session !== undefined ? { session: options.session } : {}) })
  const output = options.output !== undefined ? resolve(process.cwd(), options.output) : join(process.cwd(), defaultBugreportFilename())
  try {
    const { writeSessionExport } = await import('../activity/export.js')
    writeSessionExport(result.content, output, false)
  } catch (error) {
    process.stderr.write(`vajra: bugreport: ${briefSafe(error instanceof Error ? error.message : String(error), 1000)}\n`)
    process.exitCode = 1
    return
  }
  if (options.json === true) {
    console.log(JSON.stringify({ path: output, sessionIncluded: result.sessionIncluded, truncated: result.truncated }))
    return
  }
  console.log(`Wrote ${displaySafe(output)}`)
  for (const line of BUGREPORT_REMINDER) console.log(displaySafe(line))
}

/**
 * `vajra bugreport [--session <id|name|last>] [--output <file>] [--json]`:
 * write the support bundle described at the top of this file. The file is
 * always Markdown; `--json` changes only what is printed (the path as one
 * JSON object instead of the reminder lines).
 */
export function bugreportCommand(): Command {
  return new Command('bugreport')
    .description('Write a privacy-scrubbed Markdown bug report (versions, doctor rows, effective policy and limits, and one sanitised session summary) to a private file to attach to a GitHub issue')
    .allowExcessArguments(false)
    .option('--session <session>', 'Include this session (a session id, a session name, a unique prefix of either, or "last") instead of the last recorded session when one exists')
    .option('--output <file>', 'Write the report to this file (mode 0600; refuses to overwrite an existing file or follow a link) instead of a vajra-bugreport-<timestamp>.md file in the current directory')
    .option('--json', 'Print the output path as JSON ({path, sessionIncluded, truncated}) instead of the reminder lines; the file is still Markdown')
    .addHelpText('after', `\n${BUGREPORT_USAGE}\n\nThe report is gathered without starting a session and without making a network call, and it works with no recorded session and no state directory: a part that cannot be gathered is a note in the file, not a failure. Read the file before sharing it. The session summary is capped at ${BUGREPORT_SESSION_MAX_BYTES} bytes and the whole report at ${BUGREPORT_MAX_BYTES} bytes; a cut says so in the file.\n\nExit codes:\n  0  the report was written\n  1  the report file could not be written (it exists, is a link, or its directory is not writable)\n  125  bad options (an empty --session or --output value, an unknown option)\n`)
    .action(async (options: { session?: string; output?: string; json?: boolean }) => {
      await runBugreport(options)
    })
}

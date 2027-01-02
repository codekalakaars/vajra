import { readFileSync, readdirSync, statSync, statfsSync } from 'node:fs'
import { cpus, homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { activityRoot } from '../activity/log.js'
import { listUiSessions } from './data.js'

// Machine-wide figures for the dashboard strip, read from /proc and statfs.
// They are aggregates only, on purpose: the route returns no paths, process
// lists, command lines, environment or mount table, so holding the dashboard
// token reveals this much and no more. A source that cannot be read comes
// back as null (unavailable), never as zero, and it never stops the rest.

export interface ParsedMeminfo {
  totalBytes: number | null
  availableBytes: number | null
  swapTotalBytes: number | null
  swapFreeBytes: number | null
}

export interface MemoryInfo {
  totalBytes: number
  availableBytes: number
  usedBytes: number
  usedPercent: number
}

export interface SwapInfo {
  totalBytes: number
  freeBytes: number
  usedBytes: number
  usedPercent: number
}

export interface CpuInfo {
  percent: number
  cores: number
}

export interface CpuTemperature {
  celsius: number
  // The critical temperature the sensor itself reports, null when it gives none.
  limitCelsius: number | null
}

export interface LoadInfo {
  one: number
  five: number
  fifteen: number
  cores: number
}

export interface DiskInfo {
  // The plain name shown before "disk" in the strip ("home disk",
  // "Vajra data disk", "project disk"): a fixed server-side word, never a
  // path, because the route is aggregates-only.
  label: string
  // What this filesystem holds, as short fixed role names from the same
  // small set. A filesystem holding several of them is listed once, so the
  // popup names every role it merged instead of leaving a missing entry
  // unexplained.
  roles: DiskRole[]
  totalBytes: number | null
  freeBytes: number | null
  usedBytes: number | null
  // Space the system keeps back from everybody (blocks df counts as used
  // neither for you nor against you): total is used + free + reserved.
  reservedBytes: number | null
  usedPercent: number | null
}

export interface SystemSnapshot {
  sampledAt: number
  memory: MemoryInfo | null
  swap: SwapInfo | null
  cpu: CpuInfo | null
  // Null when this machine has no processor sensor to read, as in most virtual machines.
  cpuTemperature: CpuTemperature | null
  load: LoadInfo | null
  disks: DiskInfo[]
  uptimeSeconds: number | null
}

export interface CpuTicks {
  total: number
  idle: number
}

export interface LoadAvg {
  one: number
  five: number
  fifteen: number
}

export type DiskRole = 'state' | 'home' | 'project'

export interface DiskCandidate {
  role: DiskRole
  path: string
}

export interface StatfsLike {
  bsize: number
  blocks: number
  // All free blocks, including the ones reserved for the system: used
  // space is counted from these, exactly as df counts it.
  bfree: number
  // Blocks an unprivileged user may actually use: the free space shown.
  bavail: number
}

export interface SystemDeps {
  candidates: readonly DiskCandidate[]
  readProc?: (name: string) => string | null
  statfs?: (path: string) => StatfsLike | null
  statDev?: (path: string) => number | null
  sleep?: (ms: number) => Promise<void>
  cpuSampleMs?: number
  cpuTemperature?: () => CpuTemperature | null
  cores?: number
  now?: () => number
}

const CPU_SAMPLE_MS = 200

function percentOf(used: number, total: number): number {
  // One decimal is enough to read a percentage, and keeps the JSON short.
  return Math.round((used / total) * 1000) / 10
}

function meminfoValue(text: string, key: string): number | null {
  const match = new RegExp(`^${key}:\\s+(\\d+)\\s*(?:kB)?$`, 'm').exec(text)
  if (match === null) return null
  const bytes = Number(match[1]) * 1024
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : null
}

// Used memory is total minus what the kernel says is available without
// swapping, not total minus MemFree: free memory excludes page cache the
// kernel would hand back on demand, so it always overstates the pressure.
export function parseMeminfo(text: string): ParsedMeminfo {
  return {
    totalBytes: meminfoValue(text, 'MemTotal'),
    availableBytes: meminfoValue(text, 'MemAvailable'),
    swapTotalBytes: meminfoValue(text, 'SwapTotal'),
    swapFreeBytes: meminfoValue(text, 'SwapFree'),
  }
}

// Only the three load averages are read: the running/total process counts
// beside them are not needed to judge load against the core count.
export function parseLoadavg(text: string): LoadAvg | null {
  const fields = text.trim().split(/\s+/)
  const values = [Number(fields[0]), Number(fields[1]), Number(fields[2])]
  if (fields.length < 3 || !values.every(value => Number.isFinite(value) && value >= 0)) return null
  return { one: values[0] as number, five: values[1] as number, fifteen: values[2] as number }
}

// The aggregate "cpu" line only; per-core lines would say the same thing
// split up, and a total over all cores is the figure the strip shows. The
// guest fields are left out of the total because the kernel already counts
// them inside user and nice, so adding them would double-count.
export function parseCpuStat(text: string): CpuTicks | null {
  const line = /^cpu\s+([0-9 ]+)$/m.exec(text)?.[1]
  if (line === undefined) return null
  const fields = line.trim().split(/\s+/).map(Number)
  if (fields.length < 4 || !fields.every(value => Number.isFinite(value) && value >= 0)) return null
  const [user, nice, system, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = fields as number[]
  const total = user + nice + system + idle + iowait + irq + softirq + steal
  if (total <= 0) return null
  return { total, idle: idle + iowait }
}

// Busy time between two samples, as a percentage of all cores together.
// A zero or negative span means the counters were reset or the samples are
// the same reading, which is no measurement at all rather than 0%.
export function cpuPercentBetween(before: CpuTicks, after: CpuTicks): number | null {
  const total = after.total - before.total
  const idle = after.idle - before.idle
  if (total <= 0 || idle < 0 || idle > total) return null
  return Math.round(((total - idle) / total) * 1000) / 10
}

export function parseUptime(text: string): number | null {
  const trimmed = text.trim()
  if (trimmed === '') return null
  const seconds = Number(trimmed.split(/\s+/)[0])
  return Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : null
}

function buildDisks(candidates: readonly DiskCandidate[], statfsOf: (path: string) => StatfsLike | null, devOf: (path: string) => number | null): DiskInfo[] {
  // Group the candidates by filesystem first: the state directory, home
  // and a project usually share one disk, and repeating it would crowd the
  // strip without saying anything new. The device number is the test;
  // when it cannot be read, only the exact same path is treated as the
  // same filesystem, because nothing else can be told apart safely.
  // Grouping before naming matters: a disk is named for everything it
  // holds, so the state directory's disk stops being a separate
  // "Vajra data disk" the moment home turns out to share it.
  const groups: { roles: DiskRole[]; path: string }[] = []
  const byKey = new Map<string, { roles: DiskRole[]; path: string }>()
  for (const candidate of candidates) {
    if (candidate.path === '') continue
    const dev = devOfSafe(devOf, candidate.path)
    const key = dev !== null ? `dev:${dev}` : `path:${candidate.path}`
    const existing = byKey.get(key)
    if (existing !== undefined) {
      if (!existing.roles.includes(candidate.role)) existing.roles.push(candidate.role)
      continue
    }
    const group = { roles: [candidate.role], path: candidate.path }
    byKey.set(key, group)
    groups.push(group)
  }

  const disks: DiskInfo[] = []
  let projectCount = 0
  for (const group of groups) {
    // Home names the disk whenever home is on it, shared with the state
    // directory or a project or not, because that is the disk the reader
    // knows. Vajra's own records alone are the "Vajra data" disk. A disk
    // holding only projects is numbered among project-only disks, so a
    // project sharing the home disk never leaves a gap in the numbering.
    let label: string
    if (group.roles.includes('home')) label = 'home'
    else if (group.roles.includes('state')) label = 'Vajra data'
    else {
      projectCount += 1
      label = projectCount === 1 ? 'project' : `project ${projectCount}`
    }
    const unavailable: DiskInfo = {
      label,
      roles: [...group.roles],
      totalBytes: null,
      freeBytes: null,
      usedBytes: null,
      reservedBytes: null,
      usedPercent: null,
    }
    const stats = statfsOfSafe(statfsOf, group.path)
    if (stats === null) {
      disks.push(unavailable)
      continue
    }
    const { bsize, blocks, bfree, bavail } = stats
    if (!Number.isFinite(bsize) || bsize <= 0
      || !Number.isFinite(blocks) || blocks < 0
      || !Number.isFinite(bfree) || bfree < 0 || bfree > blocks
      || !Number.isFinite(bavail) || bavail < 0 || bavail > bfree) {
      disks.push(unavailable)
      continue
    }
    // Used is counted from bfree and free space is bavail, which is how
    // df reports a filesystem: the gap between them is space the system
    // reserves (usually for root), so counting used as total minus free
    // would charge that reserve to the reader and overstate the disk.
    // The percent therefore divides by used + free, not by the total.
    const totalBytes = blocks * bsize
    const usedBytes = (blocks - bfree) * bsize
    const freeBytes = bavail * bsize
    if (totalBytes <= 0 || usedBytes + freeBytes <= 0) {
      disks.push(unavailable)
      continue
    }
    disks.push({
      label,
      roles: [...group.roles],
      totalBytes,
      freeBytes,
      usedBytes,
      reservedBytes: totalBytes - usedBytes - freeBytes,
      usedPercent: percentOf(usedBytes, usedBytes + freeBytes),
    })
  }
  return disks
}

function devOfSafe(devOf: (path: string) => number | null, path: string): number | null {
  try {
    const dev = devOf(path)
    return typeof dev === 'number' && Number.isFinite(dev) ? dev : null
  } catch {
    return null
  }
}

function statfsOfSafe(statfsOf: (path: string) => StatfsLike | null, path: string): StatfsLike | null {
  try {
    return statfsOf(path)
  } catch {
    return null
  }
}

function defaultReadProc(name: string): string | null {
  try {
    return readFileSync(join('/proc', name), 'utf-8')
  } catch {
    return null
  }
}

function defaultStatfs(path: string): StatfsLike | null {
  try {
    const stats = statfsSync(path)
    return { bsize: stats.bsize, blocks: stats.blocks, bfree: stats.bfree, bavail: stats.bavail }
  } catch {
    return null
  }
}

function defaultStatDev(path: string): number | null {
  try {
    return statSync(path).dev
  } catch {
    return null
  }
}

// The kernel drivers that measure the processor itself. Other sensors (board,
// battery, wireless) are left out: their numbers say nothing about its limit.
const CPU_SENSORS = new Set(['coretemp', 'k10temp', 'zenpower', 'cpu_thermal'])

// The hottest processor sensor. Only one figure and its limit leave here, never
// a sensor's name or path. AMD's Tctl can carry a fixed offset, so the true
// Tdie beside it wins. The limit is "crit" and not "max", which some drivers
// fill with a number unrelated to where the processor slows down.
export function readCpuTemperature(root = '/sys/class/hwmon'): CpuTemperature | null {
  const text = (path: string): string | null => {
    try {
      return readFileSync(path, 'utf-8').trim()
    } catch {
      return null
    }
  }
  const degrees = (path: string): number | null => {
    const raw = text(path)
    if (raw === null || !/^-?\d+$/.test(raw)) return null
    const celsius = Math.round(Number(raw) / 100) / 10
    // Drivers use zero or absurd numbers for "not measured".
    return celsius > 0 && celsius <= 150 ? celsius : null
  }
  const list = (path: string): string[] => {
    try {
      return readdirSync(path)
    } catch {
      return []
    }
  }
  let hottest: CpuTemperature | null = null
  for (const device of list(root)) {
    const dir = join(root, device)
    if (!CPU_SENSORS.has(text(join(dir, 'name')) ?? '')) continue
    const sensors = list(dir).filter(file => /^temp\d+_input$/.test(file)).map(file => join(dir, file.slice(0, -'_input'.length)))
    const die = sensors.filter(sensor => text(`${sensor}_label`) === 'Tdie')
    for (const sensor of die.length > 0 ? die : sensors) {
      const celsius = degrees(`${sensor}_input`)
      if (celsius === null || (hottest !== null && celsius <= hottest.celsius)) continue
      hottest = { celsius, limitCelsius: degrees(`${sensor}_crit`) }
    }
  }
  return hottest
}

export async function buildSystemSnapshot(deps: SystemDeps): Promise<SystemSnapshot> {
  const readProc = deps.readProc ?? defaultReadProc
  const statfsOf = deps.statfs ?? defaultStatfs
  const devOf = deps.statDev ?? defaultStatDev
  const sleep = deps.sleep ?? ((ms: number) => delay(ms))
  const cores = deps.cores !== undefined && Number.isFinite(deps.cores) && deps.cores > 0 ? Math.floor(deps.cores) : 1
  const now = deps.now ?? Date.now
  const read = (name: string): string | null => {
    try {
      return readProc(name)
    } catch {
      return null
    }
  }

  const meminfoText = read('meminfo')
  const meminfo: ParsedMeminfo = meminfoText === null
    ? { totalBytes: null, availableBytes: null, swapTotalBytes: null, swapFreeBytes: null }
    : parseMeminfo(meminfoText)

  let memory: MemoryInfo | null = null
  if (meminfo.totalBytes !== null && meminfo.totalBytes > 0 && meminfo.availableBytes !== null) {
    const availableBytes = Math.min(meminfo.availableBytes, meminfo.totalBytes)
    const usedBytes = meminfo.totalBytes - availableBytes
    memory = { totalBytes: meminfo.totalBytes, availableBytes, usedBytes, usedPercent: percentOf(usedBytes, meminfo.totalBytes) }
  }

  let swap: SwapInfo | null = null
  if (meminfo.swapTotalBytes !== null && meminfo.swapFreeBytes !== null) {
    const freeBytes = Math.min(meminfo.swapFreeBytes, meminfo.swapTotalBytes)
    const usedBytes = meminfo.swapTotalBytes - freeBytes
    swap = {
      totalBytes: meminfo.swapTotalBytes,
      freeBytes,
      usedBytes,
      usedPercent: meminfo.swapTotalBytes > 0 ? percentOf(usedBytes, meminfo.swapTotalBytes) : 0,
    }
  }

  // Two stat samples a short pause apart give the current busy share; the
  // pause is inside this one request, so the first poll already has a
  // figure instead of waiting for the next poll to compare against.
  let cpu: CpuInfo | null = null
  const firstText = read('stat')
  const first = firstText === null ? null : parseCpuStat(firstText)
  if (first !== null) {
    try {
      await sleep(deps.cpuSampleMs ?? CPU_SAMPLE_MS)
    } catch {}
    const secondText = read('stat')
    const second = secondText === null ? null : parseCpuStat(secondText)
    if (second !== null) {
      const percent = cpuPercentBetween(first, second)
      if (percent !== null) cpu = { percent, cores }
    }
  }

  let cpuTemperature: CpuTemperature | null = null
  try {
    cpuTemperature = (deps.cpuTemperature ?? readCpuTemperature)()
  } catch {}

  const loadText = read('loadavg')
  const loadAvg = loadText === null ? null : parseLoadavg(loadText)
  const load: LoadInfo | null = loadAvg === null ? null : { ...loadAvg, cores }

  const uptimeText = read('uptime')
  const uptimeSeconds = uptimeText === null ? null : parseUptime(uptimeText)

  return {
    sampledAt: now(),
    memory,
    swap,
    cpu,
    cpuTemperature,
    load,
    disks: buildDisks(deps.candidates, statfsOf, devOf),
    uptimeSeconds,
  }
}

// The filesystems that matter, in priority order: the one holding Vajra's
// state, the home directory, then each running session's project. The
// client chooses none of this, so the route cannot be used to probe the
// size of an arbitrary path.
export async function collectSystemSnapshot(env: NodeJS.ProcessEnv = process.env): Promise<SystemSnapshot> {
  const candidates: DiskCandidate[] = [{ role: 'state', path: dirname(activityRoot(env)) }]
  const homeEnv = env.HOME
  candidates.push({ role: 'home', path: homeEnv !== undefined && isAbsolute(homeEnv) ? homeEnv : homedir() })

  let projects: string[] = []
  try {
    projects = listUiSessions().sessions
      .filter(session => session.state === 'running' && typeof session.project === 'string' && session.project !== '')
      .map(session => session.project as string)
  } catch {
    // A session list that cannot be read now must not hide the rest: the
    // state and home filesystems are still reported, the projects are not.
    projects = []
  }
  const seenPaths = new Set(candidates.map(candidate => candidate.path))
  for (const project of projects) {
    if (seenPaths.has(project)) continue
    seenPaths.add(project)
    candidates.push({ role: 'project', path: project })
  }

  const coreCount = cpus().length
  return buildSystemSnapshot({ candidates, cores: coreCount > 0 ? coreCount : 1 })
}

// The strip is collapsed into one quiet header chip ("Machine OK" or the
// warning text when a figure is high); clicking it opens the fuller figures
// in a native dialog. A value is marked high only when it is actually a
// concern, and the word travels with the colour so the warning never
// depends on colour alone. The popup is a native dialog: the browser gives
// it Esc, a backdrop, focus trapping and focus return, and only the
// dialog's own content is rebuilt by a poll, so the Close button, the fold
// over the full figures and the scroll position stay put while it is open. Colours come from the page's
// variables (and Canvas, which follows the same light/dark choice) so both
// themes read the same.
export const systemCss = `
  /* The machine figures live in a quiet header chip; the fuller figures stay in the Details dialog. */
  #system-strip { display: inline-flex; align-items: center; }
  #system-toggle { display: inline-flex; align-items: center; gap: 6px; max-width: 360px; font-size: 12px; padding: 2px 9px; border-radius: 99px; border: 1px solid var(--line); background: transparent; color: var(--muted); }
  #system-toggle[hidden] { display: none; }
  #system-toggle.sys-ok { color: var(--ok); border-color: var(--line); }
  #system-toggle.sys-warn { color: var(--warn); border-color: var(--warn); font-weight: 600; }
  #system-summary { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #system-dialog { box-sizing: border-box; width: min(880px, calc(100vw - 24px)); max-height: calc(100vh - 32px); max-height: calc(100dvh - 32px); padding: 0; border: 1px solid var(--line); border-radius: 10px; background: Canvas; color: CanvasText; }
  #system-dialog[open] { overflow-y: auto; }
  #system-dialog::backdrop { background: rgb(0 0 0 / 45%); }
  #system-dialog .sys-high { color: var(--bad); font-weight: 600; }
  #system-dialog .sys-stale { color: var(--warn); font-weight: 600; }
  .sys-dialog-head { position: sticky; top: 0; display: flex; gap: 12px; align-items: center; justify-content: space-between; padding: 12px 16px; border-bottom: 1px solid var(--line); background: Canvas; }
  .sys-dialog-head h2 { margin: 0; font-size: 16px; }
  #system-close { flex: none; font-size: 13px; padding: 4px 12px; border-radius: 99px; }
  #system-detail { padding: 16px; }
  #system-now { display: flex; flex-direction: column; gap: 16px; }
  /* One thing is loud: what needs attention. The cards come next, and the full figures are quiet and folded. */
  .sys-verdict { border-left: 4px solid var(--ok); padding: 2px 0 2px 14px; }
  .sys-verdict.watch { border-color: var(--warn); }
  .sys-verdict.high { border-color: var(--bad); }
  .sys-verdict p { margin: 0; }
  .sys-verdict .sys-headline { font-size: 20px; font-weight: 600; line-height: 1.3; }
  .sys-verdict .sys-more { margin-top: 4px; font-weight: 600; }
  .sys-verdict .sys-when { margin-top: 4px; color: var(--muted); font-size: 12px; }
  .sys-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }
  .sys-card { min-width: 0; padding: 14px 16px; border: 1px solid var(--line); border-radius: 10px; }
  .sys-card.watch { border-color: var(--warn); }
  .sys-card.high { border-color: var(--bad); box-shadow: inset 0 0 0 1px var(--bad); }
  .sys-card-head { display: flex; gap: 8px; align-items: baseline; justify-content: space-between; min-height: 22px; }
  .sys-card-head h3 { margin: 0; font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
  .sys-card-head h3::first-letter { text-transform: uppercase; }
  .sys-state { flex: none; font-size: 12px; font-weight: 600; }
  .sys-state.watch { color: var(--warn); }
  .sys-state.high { color: var(--bad); }
  .sys-big { margin: 2px 0 8px; font-size: 36px; font-weight: 600; line-height: 1.15; }
  .sys-big.sys-none { font-size: 18px; color: var(--muted); }
  .sys-meter { height: 8px; border-radius: 4px; background: var(--line); overflow: hidden; }
  .sys-meter div { height: 100%; min-width: 2px; border-radius: 4px; background: var(--accent); }
  .sys-card.watch .sys-meter div { background: var(--warn); }
  .sys-card.high .sys-meter div { background: var(--bad); }
  .sys-card p { margin: 8px 0 0; font-weight: 600; }
  .sys-card p + p { margin-top: 2px; font-weight: 400; font-size: 12px; color: var(--muted); }
  .sys-trend { display: flex; align-items: flex-end; justify-content: flex-end; gap: 1px; height: 28px; margin-top: 12px; border-bottom: 1px solid var(--line); }
  .sys-trend div { flex: 0 0 calc((100% - 59px) / 60); min-height: 1px; border-radius: 1px 1px 0 0; background: var(--accent); opacity: .55; }
  .sys-trend-text { margin-top: 4px; color: var(--muted); font-size: 12px; }
  #system-all { margin-top: 16px; border-top: 1px solid var(--line); padding-top: 4px; font-size: 13px; }
  #system-figures { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 16px 32px; padding-top: 8px; }
  .sys-section h3 { margin: 0 0 6px; font-size: 13px; }
  .sys-section h3::first-letter { text-transform: uppercase; }
  .sys-rows { margin: 0; }
  .sys-row { display: flex; gap: 16px; align-items: baseline; justify-content: space-between; padding: 2px 0; }
  .sys-row dt { color: var(--muted); flex: none; }
  .sys-row dd { margin: 0; text-align: right; overflow-wrap: anywhere; }
  .sys-note { color: var(--muted); }
  .sys-holds { color: var(--muted); font-size: 12px; margin: 0 0 6px; overflow-wrap: anywhere; }
  .sys-stale-note { border: 1px solid var(--warn); border-radius: 8px; padding: 8px 12px; }
  @media (max-width: 480px) { #system-toggle { max-width: 210px; } #system-dialog { width: calc(100vw - 16px); max-height: calc(100vh - 16px); max-height: calc(100dvh - 16px); } }`

export const systemHtml = `<div id="system-strip" role="region" aria-label="Machine resources"><button id="system-toggle" class="sys-chip" type="button" hidden aria-haspopup="dialog" aria-expanded="false" aria-controls="system-dialog" aria-label="Machine resources"><span id="system-summary">Machine unavailable</span></button></div><dialog id="system-dialog" aria-labelledby="system-dialog-title"><div class="sys-dialog-head"><h2 id="system-dialog-title">Machine resources</h2><button id="system-close" class="secondary" type="button">Close</button></div><div id="system-detail"><div id="system-now"></div><details id="system-all"><summary>All figures</summary><div id="system-figures"></div></details></div></dialog>`

// Everything the server sends here is still written with textContent: a
// disk label is server-sent text, so it is data to display, never markup
// to build. Polling rides the sessions poll and its
// backoff (pollSystem is called from there), so a lost server marks the
// last values stale instead of leaving them looking current. The popup
// content is rebuilt in place on each poll while the dialog itself -- and
// the Close button holding focus in it -- is never rebuilt, so a poll can
// refresh the figures without closing the popup or stealing focus; the
// dialog's scroll position is saved and restored around the rebuild.
export const systemScript = `
  var systemLast = null;
  var systemLastAt = 0;
  var systemStale = false;
  var systemOpen = false;
  var systemSummary = document.getElementById('system-summary');
  var systemDetail = document.getElementById('system-detail');
  var systemNow = document.getElementById('system-now');
  var systemFigures = document.getElementById('system-figures');
  // The last two minutes, one reading a poll, kept only in this page.
  var SYS_TREND_MS = 120000;
  var SYS_TREND_MAX = 60;
  var systemTrend = [];
  var systemToggle = document.getElementById('system-toggle');
  var systemDialog = document.getElementById('system-dialog');
  var systemClose = document.getElementById('system-close');
  function sysEl(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function sysFmtBytes(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return 'unavailable';
    var units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    var value = bytes;
    var unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value = value / 1024; unit = unit + 1; }
    return (unit === 0 ? String(Math.round(value)) : value.toFixed(1).replace(/\\.0$/, '')) + ' ' + units[unit];
  }
  function sysPct(value) { return typeof value === 'number' && isFinite(value) ? Math.round(value) + '%' : 'unavailable'; }
  function sysPct1(value) {
    if (typeof value !== 'number' || !isFinite(value)) return 'unavailable';
    var text = (Math.round(value * 10) / 10).toFixed(1);
    if (text.slice(-2) === '.0') text = text.slice(0, -2);
    return text + '%';
  }
  function sysClock(ms) {
    if (typeof ms !== 'number' || !isFinite(ms)) return 'unavailable';
    var date = new Date(ms);
    if (isNaN(date.getTime())) return 'unavailable';
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
  }
  function sysCount(value) { return typeof value === 'number' && isFinite(value) ? String(value) : 'unavailable'; }
  function sysDiskName(disk) { return String((disk && disk.label) || 'disk') + ' disk'; }
  // df rounds its whole-percent column up to the next point (84.4% shows
  // as 85%), and the strip is the figure readers compare with df, so the
  // bar's disk percent rounds the same way. The popup keeps the exact
  // one-decimal percent behind it. Computed from the bytes, not the
  // rounded percent, so a fraction the server rounded away still counts.
  function sysDiskPct(disk) {
    var used = disk && disk.usedBytes;
    var free = disk && disk.freeBytes;
    if (typeof used === 'number' && isFinite(used) && used >= 0 && typeof free === 'number' && isFinite(free) && free >= 0 && used + free > 0) {
      return String(Math.ceil((used / (used + free)) * 100)) + '%';
    }
    var pct = disk && disk.usedPercent;
    return typeof pct === 'number' && isFinite(pct) ? String(Math.ceil(pct)) + '%' : 'unavailable';
  }
  // The server sends only the fixed role names it merged for a filesystem,
  // and this order reads naturally, so an unknown role from a malformed
  // answer adds no words rather than reaching the page as text to show.
  var SYS_ROLE_WORDS = { home: 'home folder', state: "Vajra's records", project: 'project files' };
  function sysHolds(disk) {
    if (!disk || !Array.isArray(disk.roles)) return '';
    var words = [];
    ['home', 'state', 'project'].forEach(function (role) {
      if (disk.roles.indexOf(role) >= 0) words.push(SYS_ROLE_WORDS[role]);
    });
    return words.length ? 'Holds: ' + words.join(', ') : '';
  }
  function sysSection(title) {
    var sec = sysEl('section', 'sys-section');
    sec.appendChild(sysEl('h3', '', title));
    return sec;
  }
  function sysList(sec) {
    var list = sysEl('dl', 'sys-rows');
    sec.appendChild(list);
    return list;
  }
  function sysRow(list, label, value, high) {
    var row = sysEl('div', 'sys-row');
    row.appendChild(sysEl('dt', '', label));
    row.appendChild(sysEl('dd', high ? 'sys-high' : '', value));
    list.appendChild(row);
  }
  function sysNoteSection(title, note) {
    var sec = sysSection(title);
    sec.appendChild(sysEl('div', 'sys-note', note));
    return sec;
  }
  function sysLoad(value) { return typeof value === 'number' && isFinite(value) ? value.toFixed(2) : 'unavailable'; }
  function sysHigh(value) { return typeof value === 'number' && isFinite(value) && value >= 90; }
  // Watch comes before high and only inside the popup: the header chip keeps to what is high.
  function sysLevel(value) { return sysHigh(value) ? 'high' : typeof value === 'number' && isFinite(value) && value >= 80 ? 'watch' : ''; }
  function sysAgo(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + 's ago';
    var m = Math.round(s / 60);
    if (m < 60) return m + 'm ago';
    return Math.round(m / 60) + 'h ago';
  }
  function sysUptime(seconds) {
    var left = Math.floor(seconds);
    if (left < 60) return left + 's';
    var d = Math.floor(left / 86400); left = left % 86400;
    var h = Math.floor(left / 3600); left = left % 3600;
    var m = Math.floor(left / 60);
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + m + 'm';
    return m + 'm';
  }
  function sysHasTemp(data) { return !!data.cpuTemperature && typeof data.cpuTemperature.celsius === 'number' && isFinite(data.cpuTemperature.celsius); }
  function sysTemp(value) { return Math.floor(value) + '°C'; }
  // Judged only against the limit the processor reports, and only when the last
  // three readings agree: a short burst of work heats it for a moment every time.
  function sysTempLevel(data) {
    var limit = sysHasTemp(data) ? data.cpuTemperature.limitCelsius : null;
    var last = systemTrend.slice(-3);
    if (typeof limit !== 'number' || last.length < 3) return '';
    function all(least) { return last.every(function (one) { return typeof one.temp === 'number' && one.temp >= least; }); }
    return all(limit) ? 'high' : all(limit - 10) ? 'watch' : '';
  }
  function systemSegments(data) {
    var segs = [];
    if (data.memory) {
      var high = sysHigh(data.memory.usedPercent);
      segs.push({ text: 'Memory ' + sysFmtBytes(data.memory.usedBytes) + ' of ' + sysFmtBytes(data.memory.totalBytes) + ' (' + sysPct(data.memory.usedPercent) + ')' + (high ? ' — high' : ''), high: high });
    }
    if (data.cpu && typeof data.cpu.percent === 'number' && isFinite(data.cpu.percent)) {
      segs.push({ text: 'CPU ' + Math.round(data.cpu.percent) + '%', high: false });
    }
    if (sysTempLevel(data) === 'high') segs.push({ text: 'CPU temperature ' + sysTemp(data.cpuTemperature.celsius) + ' — high', high: true });
    if (data.load && typeof data.load.one === 'number' && isFinite(data.load.one)) {
      var loadHigh = typeof data.load.cores === 'number' && data.load.one > data.load.cores;
      segs.push({ text: 'Load ' + sysLoad(data.load.one) + ' of ' + data.load.cores + ' cores' + (loadHigh ? ' — high' : ''), high: loadHigh });
    }
    if (data.swap && typeof data.swap.totalBytes === 'number' && data.swap.totalBytes > 0) {
      var swapHigh = sysHigh(data.swap.usedPercent);
      segs.push({ text: 'Swap ' + sysFmtBytes(data.swap.usedBytes) + ' of ' + sysFmtBytes(data.swap.totalBytes) + ' (' + sysPct(data.swap.usedPercent) + ')' + (swapHigh ? ' — high' : ''), high: swapHigh });
    }
    (data.disks || []).forEach(function (disk) {
      if (disk && typeof disk.usedPercent === 'number' && isFinite(disk.usedPercent)) {
        var diskHigh = sysHigh(disk.usedPercent);
        segs.push({ text: sysDiskName(disk) + ' ' + sysDiskPct(disk) + (diskHigh ? ' — high' : ''), high: diskHigh });
      }
    });
    return segs;
  }
  // The popup body, rebuilt in place by each poll into the one container
  // inside the dialog: headings and label/value rows, not a pile of
  // sentences, so each figure can be found and checked on its own. Every
  // server-sent string reaches it through textContent above.
  // One busy moment is ordinary, so the processor is called busy only when the last three readings all were.
  function sysCpuBusy() {
    var last = systemTrend.slice(-3);
    return last.length === 3 && last.every(function (one) { return sysHigh(one.cpu); });
  }
  function sysReadable(disk) { return !!disk && typeof disk.usedPercent === 'number' && isFinite(disk.usedPercent); }
  function sysLoadHigh(data) { return !!data.load && typeof data.load.one === 'number' && typeof data.load.cores === 'number' && data.load.one > data.load.cores; }
  // What needs a person, the worst first, each as one plain sentence.
  function systemConcerns(data) {
    var found = [];
    function add(level, high, watch) { if (level) found.push({ level: level, text: level === 'high' ? high : watch }); }
    (data.disks || []).forEach(function (disk) {
      if (!disk) return;
      var name = sysDiskName(disk);
      name = name.charAt(0).toUpperCase() + name.slice(1);
      var left = sysFmtBytes(disk.freeBytes) + ' left';
      add(sysLevel(disk.usedPercent), name + ' is almost full: ' + left, name + ' is filling up: ' + left);
    });
    if (data.memory) {
      var available = sysFmtBytes(data.memory.availableBytes) + ' available';
      add(sysLevel(data.memory.usedPercent), 'Memory is almost used up: ' + available, 'Memory is getting tight: ' + available);
    }
    if (sysLoadHigh(data)) add('high', 'More work is waiting than the processor can do: load ' + sysLoad(data.load.one) + ' on ' + data.load.cores + ' cores');
    else if (data.cpu && sysCpuBusy()) add('watch', '', 'The processor is busy: ' + Math.floor(data.cpu.percent) + '% in use');
    var heat = sysTempLevel(data);
    if (heat) add(heat, 'The processor is at its heat limit: ' + sysTemp(data.cpuTemperature.celsius) + ', so it may be slowing down', 'The processor is running hot: ' + sysTemp(data.cpuTemperature.celsius) + ', and its limit is ' + sysTemp(data.cpuTemperature.limitCelsius));
    if (data.swap && data.swap.totalBytes > 0) add(sysLevel(data.swap.usedPercent), 'Swap is almost full: ' + sysFmtBytes(data.swap.freeBytes) + ' left', 'Swap is filling up: ' + sysFmtBytes(data.swap.freeBytes) + ' left');
    return found.filter(function (one) { return one.level === 'high'; }).concat(found.filter(function (one) { return one.level === 'watch'; }));
  }
  function sysVerdict(data) {
    var concerns = systemConcerns(data);
    var missing = [];
    if (!data.memory) missing.push('memory');
    if (!data.cpu) missing.push('CPU');
    var disks = data.disks || [];
    if (!disks.some(sysReadable)) missing.push('disks');
    var nothing = missing.length === 3;
    if (disks.some(sysReadable)) disks.forEach(function (disk) { if (!sysReadable(disk)) missing.push(sysDiskName(disk)); });
    var box = sysEl('div', 'sys-verdict' + (concerns.length ? ' ' + concerns[0].level : missing.length ? ' watch' : ''));
    box.appendChild(sysEl('p', 'sys-headline', concerns.length ? concerns[0].text : nothing ? 'The figures are unavailable' : missing.length ? 'Nothing needs attention in what could be read' : 'Nothing needs attention'));
    concerns.slice(1).forEach(function (one) { box.appendChild(sysEl('p', 'sys-more', one.text)); });
    if (missing.length && !nothing) box.appendChild(sysEl('p', 'sys-when', 'Not readable: ' + missing.join(', ')));
    var up = typeof data.uptimeSeconds === 'number' && isFinite(data.uptimeSeconds) && data.uptimeSeconds >= 0 ? ' · on for ' + sysUptime(data.uptimeSeconds) : '';
    box.appendChild(sysEl('p', 'sys-when', 'Updated ' + sysClock(typeof data.sampledAt === 'number' && isFinite(data.sampledAt) ? data.sampledAt : systemLastAt) + up));
    return box;
  }
  // A card's number is rounded down, so 89.9% never reads as the 90% that would be marked high. The exact one is in the figures below.
  // A temperature passes its own text to show, and its percent is the share of its limit, null without one.
  function sysCard(title, percent, level, word, lines, trend, shown) {
    var known = typeof percent === 'number' && isFinite(percent);
    var card = sysEl('section', 'sys-card' + (level ? ' ' + level : ''));
    var head = sysEl('div', 'sys-card-head');
    head.appendChild(sysEl('h3', '', title));
    if (level) head.appendChild(sysEl('span', 'sys-state ' + level, word));
    card.appendChild(head);
    card.appendChild(sysEl('div', 'sys-big' + (known || shown ? '' : ' sys-none'), shown || (known ? Math.floor(percent) + '%' : 'unavailable')));
    if (!known && !shown) return card;
    if (known) {
      var meter = sysEl('div', 'sys-meter');
      meter.setAttribute('aria-hidden', 'true');
      var fill = sysEl('div', '');
      fill.style.width = Math.max(0, Math.min(100, percent)) + '%';
      meter.appendChild(fill);
      card.appendChild(meter);
    }
    lines.forEach(function (line) { if (line) card.appendChild(sysEl('p', '', line)); });
    if (trend) sysTrend(card, trend);
    return card;
  }
  function sysTrend(card, key) {
    var seen = systemTrend.filter(function (one) { return typeof one[key] === 'number' && isFinite(one[key]); });
    if (seen.length < 3) return;
    var chart = sysEl('div', 'sys-trend');
    chart.setAttribute('aria-hidden', 'true');
    var unit = key === 'temp' ? '°C' : '%';
    var low = Infinity;
    var high = 0;
    seen.forEach(function (one) {
      low = Math.min(low, one[key]);
      high = Math.max(high, one[key]);
      var bar = sysEl('div', '');
      bar.style.height = Math.max(0, Math.min(100, one[key])) + '%';
      chart.appendChild(bar);
    });
    card.appendChild(chart);
    var seconds = Math.round((seen[seen.length - 1].at - seen[0].at) / 1000);
    var range = Math.floor(low) === Math.floor(high) ? 'steady at ' + Math.floor(low) + unit : 'between ' + Math.floor(low) + unit + ' and ' + Math.floor(high) + unit;
    card.appendChild(sysEl('div', 'sys-trend-text', 'Last ' + (seconds < 90 ? seconds + ' seconds' : '2 minutes') + ': ' + range));
  }
  function renderSystemNow(data) {
    if (!systemNow) return;
    systemNow.replaceChildren();
    if (systemStale) {
      systemNow.appendChild(sysEl('div', 'sys-stale-note sys-stale', 'Stale — showing the last values received' + (systemLastAt ? ' (' + sysAgo(Date.now() - systemLastAt) + ')' : '') + '.'));
    }
    systemNow.appendChild(sysVerdict(data));
    var cards = [];
    var memory = data.memory;
    var swap = data.swap && data.swap.totalBytes > 0 ? 'Swap ' + sysPct(data.swap.usedPercent) + ' used' : data.swap ? 'No swap' : 'Swap unavailable';
    var memoryLevel = memory ? sysLevel(memory.usedPercent) : '';
    cards.push(sysCard('Memory', memory ? memory.usedPercent : null, memoryLevel, memoryLevel === 'high' ? 'Almost used up' : 'Getting tight',
      memory ? [sysFmtBytes(memory.availableBytes) + ' available of ' + sysFmtBytes(memory.totalBytes), swap] : [], 'memory'));
    var loadHigh = sysLoadHigh(data);
    cards.push(sysCard('CPU', data.cpu ? data.cpu.percent : null, loadHigh ? 'high' : data.cpu && sysCpuBusy() ? 'watch' : '', loadHigh ? 'Overloaded' : 'Busy',
      data.cpu ? [sysCount(data.cpu.cores) + ' cores', data.load ? 'Load ' + sysLoad(data.load.one) + (loadHigh ? ', above' : ' of') + ' the ' + sysCount(data.load.cores) + ' it can carry' : 'Load unavailable'] : [], 'cpu'));
    // A machine without the sensor gets no card: nothing is wrong with it.
    if (sysHasTemp(data)) {
      var heat = data.cpuTemperature;
      var limited = typeof heat.limitCelsius === 'number';
      var heatLevel = sysTempLevel(data);
      var room = limited ? Math.floor(heat.limitCelsius) - Math.floor(heat.celsius) : 0;
      cards.push(sysCard('CPU temperature', limited ? heat.celsius / heat.limitCelsius * 100 : null, heatLevel, heatLevel === 'high' ? 'At its limit' : 'Hot',
        [!limited ? 'Its limit is not reported' : room > 0 ? room + '° below its ' + sysTemp(heat.limitCelsius) + ' limit' : 'At its ' + sysTemp(heat.limitCelsius) + ' limit'], 'temp', sysTemp(heat.celsius)));
    }
    (data.disks || []).forEach(function (disk) {
      // One that cannot be read is named under the headline and in the figures, and takes no card.
      if (!sysReadable(disk)) return;
      var level = sysLevel(disk.usedPercent);
      cards.push(sysCard(sysDiskName(disk), disk.usedPercent, level, level === 'high' ? 'Almost full' : 'Filling up',
        [sysFmtBytes(disk.freeBytes) + ' free of ' + sysFmtBytes(disk.totalBytes), sysHolds(disk)], null));
    });
    // What needs attention comes first; otherwise the order stays the same.
    var grid = sysEl('div', 'sys-cards');
    ['high', 'watch', ''].forEach(function (level) {
      cards.forEach(function (card) { if (card.className === 'sys-card' + (level ? ' ' + level : '')) grid.appendChild(card); });
    });
    systemNow.appendChild(grid);
  }
  function renderSystemDetail(data) {
    renderSystemNow(data);
    if (!systemFigures) return;
    systemFigures.replaceChildren();
    if (data.memory) {
      var mem = sysSection('Memory');
      var memList = sysList(mem);
      var memHigh = sysHigh(data.memory.usedPercent);
      sysRow(memList, 'Used', sysFmtBytes(data.memory.usedBytes) + ' (' + sysPct1(data.memory.usedPercent) + ')' + (memHigh ? ' — high' : ''), memHigh);
      sysRow(memList, 'Available', sysFmtBytes(data.memory.availableBytes));
      sysRow(memList, 'Total', sysFmtBytes(data.memory.totalBytes));
      systemFigures.appendChild(mem);
    } else systemFigures.appendChild(sysNoteSection('Memory', 'unavailable'));
    if (data.swap && typeof data.swap.totalBytes === 'number' && data.swap.totalBytes > 0) {
      var swap = sysSection('Swap');
      var swapList = sysList(swap);
      var swapHigh = sysHigh(data.swap.usedPercent);
      sysRow(swapList, 'Used', sysFmtBytes(data.swap.usedBytes) + ' (' + sysPct1(data.swap.usedPercent) + ')' + (swapHigh ? ' — high' : ''), swapHigh);
      sysRow(swapList, 'Free', sysFmtBytes(data.swap.freeBytes));
      sysRow(swapList, 'Total', sysFmtBytes(data.swap.totalBytes));
      systemFigures.appendChild(swap);
    } else if (data.swap) systemFigures.appendChild(sysNoteSection('Swap', 'none configured'));
    else systemFigures.appendChild(sysNoteSection('Swap', 'unavailable'));
    if (data.cpu && typeof data.cpu.percent === 'number' && isFinite(data.cpu.percent)) {
      var cpu = sysSection('CPU');
      var cpuList = sysList(cpu);
      // The figure is two stat samples a short pause apart, so the popup
      // says so instead of letting it read as a measured average.
      sysRow(cpuList, 'Use', Math.round(data.cpu.percent) + '% (short sample)');
      sysRow(cpuList, 'Cores', sysCount(data.cpu.cores));
      systemFigures.appendChild(cpu);
    } else systemFigures.appendChild(sysNoteSection('CPU', 'unavailable'));
    if (sysHasTemp(data)) {
      var temp = sysSection('CPU temperature');
      var tempList = sysList(temp);
      var tempHigh = sysTempLevel(data) === 'high';
      sysRow(tempList, 'Now', data.cpuTemperature.celsius + '°C' + (tempHigh ? ' — high' : ''), tempHigh);
      sysRow(tempList, 'Limit', typeof data.cpuTemperature.limitCelsius === 'number' ? data.cpuTemperature.limitCelsius + '°C' : 'not reported');
      systemFigures.appendChild(temp);
    } else systemFigures.appendChild(sysNoteSection('CPU temperature', 'no sensor to read'));
    if (data.load) {
      var load = sysSection('Load');
      var loadList = sysList(load);
      var loadHigh = typeof data.load.one === 'number' && typeof data.load.cores === 'number' && data.load.one > data.load.cores;
      sysRow(loadList, '1 minute', sysLoad(data.load.one) + (loadHigh ? ' — high' : ''), loadHigh);
      sysRow(loadList, '5 minutes', sysLoad(data.load.five));
      sysRow(loadList, '15 minutes', sysLoad(data.load.fifteen));
      sysRow(loadList, 'Cores', sysCount(data.load.cores));
      systemFigures.appendChild(load);
    } else systemFigures.appendChild(sysNoteSection('Load', 'unavailable'));
    if (data.disks && data.disks.length) {
      data.disks.forEach(function (disk) {
        var sec = sysSection(sysDiskName(disk));
        var holds = sysHolds(disk);
        if (holds) sec.appendChild(sysEl('div', 'sys-holds', holds));
        if (disk && typeof disk.usedPercent === 'number' && isFinite(disk.usedPercent)) {
          var list = sysList(sec);
          var diskHigh = sysHigh(disk.usedPercent);
          sysRow(list, 'Used', sysFmtBytes(disk.usedBytes) + ' (' + sysPct1(disk.usedPercent) + ')' + (diskHigh ? ' — high' : ''), diskHigh);
          sysRow(list, 'Free', sysFmtBytes(disk.freeBytes));
          // Used + free need not make the total: the difference is space
          // the system reserves, shown as its own row so the figures add
          // up instead of looking short by however much was reserved.
          var reserved = typeof disk.reservedBytes === 'number' && isFinite(disk.reservedBytes) ? disk.reservedBytes
            : (typeof disk.totalBytes === 'number' && typeof disk.usedBytes === 'number' && typeof disk.freeBytes === 'number' ? disk.totalBytes - disk.usedBytes - disk.freeBytes : null);
          if (reserved !== null && reserved >= 0) sysRow(list, 'Reserved by the system', sysFmtBytes(reserved));
          sysRow(list, 'Size', sysFmtBytes(disk.totalBytes));
        } else sec.appendChild(sysEl('div', 'sys-note', 'unavailable'));
        systemFigures.appendChild(sec);
      });
    } else systemFigures.appendChild(sysNoteSection('Disks', 'unavailable'));
    var sysSec = sysSection('System');
    var sysListEl = sysList(sysSec);
    sysRow(sysListEl, 'Uptime', typeof data.uptimeSeconds === 'number' && isFinite(data.uptimeSeconds) && data.uptimeSeconds >= 0 ? sysUptime(data.uptimeSeconds) : 'unavailable');
    sysRow(sysListEl, 'Last updated', sysClock(typeof data.sampledAt === 'number' && isFinite(data.sampledAt) ? data.sampledAt : systemLastAt));
    systemFigures.appendChild(sysSec);
  }
  function systemIsOpen() { return systemOpen || !!(systemDialog && systemDialog.open); }
  function systemChip(data) {
    var segs = systemSegments(data);
    if (!segs.length) return { text: 'Machine unavailable', warn: false };
    var high = segs.filter(function (seg) { return seg.high; });
    if (high.length) {
      var words = high.map(function (seg) { return seg.text.replace(/ — high$/, ''); });
      return { text: 'Machine high: ' + words.join(' · '), warn: true };
    }
    return { text: 'Machine OK', warn: false };
  }
  function renderSystemStrip() {
    if (!systemSummary || !systemDetail) return;
    // A poll while the popup is open rebuilds only its body, in the same
    // synchronous turn, so it never paints empty or flickers shut; the
    // dialog's scroll is put back afterwards because replacing the body
    // can otherwise let the browser clamp it while the height changes.
    var dialogScroll = systemDialog ? systemDialog.scrollTop : 0;
    if (!systemLast) {
      if (systemNow) systemNow.replaceChildren();
      if (systemFigures) systemFigures.replaceChildren();
      systemSummary.textContent = 'Machine unavailable';
      if (systemToggle) { systemToggle.hidden = true; systemToggle.setAttribute('aria-expanded', 'false'); }
      return;
    }
    var chip = systemChip(systemLast);
    var chipText = chip.text + (systemStale ? ' · stale' : '');
    systemSummary.textContent = chipText;
    if (systemToggle) {
      systemToggle.hidden = false;
      systemToggle.className = 'sys-chip ' + (chip.warn ? 'sys-warn' : 'sys-ok');
      systemToggle.setAttribute('aria-label', 'Machine resources: ' + chipText);
      systemToggle.setAttribute('aria-expanded', systemIsOpen() ? 'true' : 'false');
    }
    renderSystemDetail(systemLast);
    if (systemDialog && typeof dialogScroll === 'number') systemDialog.scrollTop = dialogScroll;
  }
  function openSystemDialog() {
    if (!systemDialog || !systemToggle) return;
    if (systemIsOpen()) { systemOpen = true; return; }
    systemOpen = true;
    renderSystemStrip();
    try {
      if (typeof systemDialog.showModal === 'function') systemDialog.showModal();
      else if (typeof systemDialog.setAttribute === 'function') systemDialog.setAttribute('open', '');
    } catch (ignored) {
      // showModal refuses a dialog that is already open; that race needs
      // no recovery here, because the popup is then already showing.
    }
    systemToggle.setAttribute('aria-expanded', 'true');
    // showModal moves focus into the dialog, but naming the Close button
    // here keeps the landing spot the same in every browser.
    if (systemClose && typeof systemClose.focus === 'function') systemClose.focus();
  }
  function closeSystemDialog() {
    if (!systemDialog) return;
    systemOpen = false;
    if (systemDialog.open && typeof systemDialog.close === 'function') systemDialog.close();
    else if (systemToggle) systemToggle.setAttribute('aria-expanded', 'false');
  }
  function onSystemDialogClosed() {
    // Every way out of a modal dialog -- the Close button, Esc and a click
    // on the backdrop -- arrives here on its close event, so the strip
    // button is put back in step and takes focus back where it started.
    systemOpen = false;
    if (systemToggle) {
      systemToggle.setAttribute('aria-expanded', 'false');
      if (typeof systemToggle.focus === 'function') systemToggle.focus();
    }
  }
  function markSystemStale() {
    // The server could not be reached (or the system route failed): the
    // last values stay only as clearly stale, never as if they were new.
    systemStale = true;
    renderSystemStrip();
  }
  function pollSystem() {
    return api('/api/system').then(function (data) {
      if (!data || typeof data !== 'object') { markSystemStale(); return; }
      systemLast = data;
      systemLastAt = Date.now();
      systemStale = false;
      systemTrend.push({ at: systemLastAt, cpu: data.cpu ? data.cpu.percent : null, memory: data.memory ? data.memory.usedPercent : null, temp: sysHasTemp(data) ? data.cpuTemperature.celsius : null });
      systemTrend = systemTrend.filter(function (one) { return systemLastAt - one.at <= SYS_TREND_MS; }).slice(-SYS_TREND_MAX);
      renderSystemStrip();
    }, function () { markSystemStale(); });
  }
  if (systemToggle) systemToggle.onclick = function () { if (systemIsOpen()) closeSystemDialog(); else openSystemDialog(); };
  if (systemClose) systemClose.onclick = function () { closeSystemDialog(); };
  if (systemDialog) {
    systemDialog.onclose = function () { onSystemDialogClosed(); };
    // A click on the backdrop reaches the dialog with the dialog itself
    // as the target, while a click inside it names the child hit, so only
    // the backdrop click closes it from here. Esc needs no handler: the
    // browser closes a modal dialog for it and the close event above
    // puts the strip button back in step.
    systemDialog.onclick = function (ev) { if (ev && ev.target === systemDialog) closeSystemDialog(); };
  }
  renderSystemStrip();
`

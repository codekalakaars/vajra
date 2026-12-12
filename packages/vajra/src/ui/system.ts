import { readFileSync, statSync, statfsSync } from 'node:fs'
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

export interface LoadInfo {
  one: number
  five: number
  fifteen: number
  cores: number
}

export interface DiskInfo {
  label: string
  totalBytes: number | null
  freeBytes: number | null
  usedBytes: number | null
  usedPercent: number | null
}

export interface SystemSnapshot {
  sampledAt: number
  memory: MemoryInfo | null
  swap: SwapInfo | null
  cpu: CpuInfo | null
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
  bavail: number
}

export interface SystemDeps {
  candidates: readonly DiskCandidate[]
  readProc?: (name: string) => string | null
  statfs?: (path: string) => StatfsLike | null
  statDev?: (path: string) => number | null
  sleep?: (ms: number) => Promise<void>
  cpuSampleMs?: number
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
  const disks: DiskInfo[] = []
  const seen = new Set<string>()
  let projectCount = 0
  for (const candidate of candidates) {
    if (candidate.path === '') continue
    // Each filesystem is listed once: the state directory, home and a
    // project usually share one disk, and repeating it would crowd the
    // strip without saying anything new. The device number is the test;
    // when it cannot be read, only the exact same path is treated as a
    // repeat, because nothing else can be told apart safely.
    const dev = devOfSafe(devOf, candidate.path)
    const key = dev !== null ? `dev:${dev}` : `path:${candidate.path}`
    if (seen.has(key)) continue
    seen.add(key)
    let label: string
    if (candidate.role === 'state') label = 'state'
    else if (candidate.role === 'home') label = 'home'
    else {
      projectCount += 1
      label = projectCount === 1 ? 'project' : `project ${projectCount}`
    }
    const stats = statfsOfSafe(statfsOf, candidate.path)
    if (stats === null) {
      disks.push({ label, totalBytes: null, freeBytes: null, usedBytes: null, usedPercent: null })
      continue
    }
    const { bsize, blocks, bavail } = stats
    if (!Number.isFinite(bsize) || bsize <= 0 || !Number.isFinite(blocks) || blocks < 0 || !Number.isFinite(bavail) || bavail < 0 || bavail > blocks) {
      disks.push({ label, totalBytes: null, freeBytes: null, usedBytes: null, usedPercent: null })
      continue
    }
    // Free is bavail, the space an unprivileged user can actually use,
    // which is the same choice freeDiskBytes in guardrails.ts makes.
    const totalBytes = blocks * bsize
    const freeBytes = bavail * bsize
    if (totalBytes <= 0) {
      disks.push({ label, totalBytes: null, freeBytes: null, usedBytes: null, usedPercent: null })
      continue
    }
    const usedBytes = totalBytes - freeBytes
    disks.push({ label, totalBytes, freeBytes, usedBytes, usedPercent: percentOf(usedBytes, totalBytes) })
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
    return { bsize: stats.bsize, blocks: stats.blocks, bavail: stats.bavail }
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

// The strip itself: one quiet line under the header, wrapping on narrow
// screens, with the fuller figures behind the Details button. A value is
// marked high only when it is actually a concern, and the word travels
// with the colour so the warning never depends on colour alone.
export const systemCss = `
  #system-strip { display: flex; gap: 4px 10px; align-items: baseline; flex-wrap: wrap; padding: 6px 20px; border-bottom: 1px solid var(--line); font-size: 12px; color: var(--muted); }
  #system-strip .sys-high { color: var(--bad); font-weight: 600; }
  #system-strip .sys-stale { color: var(--warn); font-weight: 600; }
  #system-toggle { font-size: 12px; padding: 1px 8px; border-radius: 99px; }
  #system-detail { flex-basis: 100%; display: flex; flex-direction: column; gap: 2px; }
  #system-detail[hidden] { display: none; }
  @media (max-width: 480px) { #system-strip { padding: 6px 12px; } }`

export const systemHtml = `<div id="system-strip" role="region" aria-label="Machine resources"><span id="system-summary">Machine unavailable</span><button id="system-toggle" class="secondary" type="button" hidden aria-expanded="false">Details</button><div id="system-detail" hidden></div></div>`

// Everything the server sends here is still written with textContent: a
// disk label is server-sent text, so it is data to display, never markup
// to build. Polling rides the sessions poll and its
// backoff (pollSystem is called from there), so a lost server marks the
// last values stale instead of leaving them looking current.
export const systemScript = `
  var systemLast = null;
  var systemLastAt = 0;
  var systemStale = false;
  var systemOpen = false;
  var systemSummary = document.getElementById('system-summary');
  var systemDetail = document.getElementById('system-detail');
  var systemToggle = document.getElementById('system-toggle');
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
  function sysLoad(value) { return typeof value === 'number' && isFinite(value) ? value.toFixed(2) : 'unavailable'; }
  function sysHigh(value) { return typeof value === 'number' && isFinite(value) && value >= 90; }
  function sysAgo(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + 's ago';
    var m = Math.round(s / 60);
    if (m < 60) return m + 'm ago';
    return Math.round(m / 60) + 'h ago';
  }
  function sysUptime(seconds) {
    var left = Math.floor(seconds);
    var d = Math.floor(left / 86400); left = left % 86400;
    var h = Math.floor(left / 3600); left = left % 3600;
    var m = Math.floor(left / 60);
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + m + 'm';
    return m + 'm';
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
        segs.push({ text: String(disk.label || 'disk') + ' disk ' + sysPct(disk.usedPercent) + (diskHigh ? ' — high' : ''), high: diskHigh });
      }
    });
    return segs;
  }
  function systemDetailLines(data) {
    var lines = [];
    if (systemStale) lines.push('Stale — showing the last values received' + (systemLastAt ? ' (' + sysAgo(Date.now() - systemLastAt) + ')' : '') + '.');
    if (data.memory) {
      lines.push('Memory: ' + sysFmtBytes(data.memory.usedBytes) + ' used of ' + sysFmtBytes(data.memory.totalBytes) + ' (' + sysPct(data.memory.usedPercent) + '), ' + sysFmtBytes(data.memory.availableBytes) + ' available' + (sysHigh(data.memory.usedPercent) ? ' — high' : '') + '.');
    } else lines.push('Memory: unavailable.');
    if (data.swap) {
      if (data.swap.totalBytes > 0) lines.push('Swap: ' + sysFmtBytes(data.swap.usedBytes) + ' used of ' + sysFmtBytes(data.swap.totalBytes) + ' (' + sysPct(data.swap.usedPercent) + '), ' + sysFmtBytes(data.swap.freeBytes) + ' free' + (sysHigh(data.swap.usedPercent) ? ' — high' : '') + '.');
      else lines.push('Swap: none configured.');
    } else lines.push('Swap: unavailable.');
    if (data.cpu && typeof data.cpu.percent === 'number' && isFinite(data.cpu.percent)) lines.push('CPU: ' + Math.round(data.cpu.percent) + '% of ' + data.cpu.cores + ' cores.');
    else lines.push('CPU: unavailable.');
    if (data.load) lines.push('Load average: ' + sysLoad(data.load.one) + ' / ' + sysLoad(data.load.five) + ' / ' + sysLoad(data.load.fifteen) + ' (1, 5 and 15 minutes) on ' + data.load.cores + ' cores' + (typeof data.load.one === 'number' && typeof data.load.cores === 'number' && data.load.one > data.load.cores ? ' — high' : '') + '.');
    else lines.push('Load average: unavailable.');
    if (data.disks && data.disks.length) {
      data.disks.forEach(function (disk) {
        if (disk && typeof disk.usedPercent === 'number' && isFinite(disk.usedPercent)) {
          lines.push(String(disk.label || 'disk') + ' disk: ' + sysFmtBytes(disk.usedBytes) + ' used, ' + sysFmtBytes(disk.freeBytes) + ' free of ' + sysFmtBytes(disk.totalBytes) + ' (' + sysPct(disk.usedPercent) + ')' + (sysHigh(disk.usedPercent) ? ' — high' : '') + '.');
        } else {
          lines.push(String((disk && disk.label) || 'disk') + ' disk: unavailable.');
        }
      });
    } else lines.push('Disks: unavailable.');
    if (typeof data.uptimeSeconds === 'number' && isFinite(data.uptimeSeconds)) lines.push('Up: ' + sysUptime(data.uptimeSeconds) + '.');
    return lines;
  }
  function renderSystemStrip() {
    if (!systemSummary || !systemDetail) return;
    systemSummary.replaceChildren();
    systemDetail.replaceChildren();
    if (!systemLast) {
      systemSummary.textContent = 'Machine unavailable';
      if (systemToggle) { systemToggle.hidden = true; systemToggle.setAttribute('aria-expanded', 'false'); }
      systemDetail.hidden = true;
      return;
    }
    var segs = systemSegments(systemLast);
    if (!segs.length) systemSummary.textContent = 'Machine unavailable';
    segs.forEach(function (seg, index) {
      if (index > 0) systemSummary.appendChild(sysEl('span', '', ' · '));
      systemSummary.appendChild(sysEl('span', seg.high ? 'sys-high' : '', seg.text));
    });
    if (systemStale && segs.length) {
      systemSummary.appendChild(sysEl('span', 'sys-stale', ' · stale' + (systemLastAt ? ' (' + sysAgo(Date.now() - systemLastAt) + ')' : '')));
    }
    systemDetailLines(systemLast).forEach(function (text) { systemDetail.appendChild(sysEl('div', '', text)); });
    if (systemToggle) {
      systemToggle.hidden = false;
      systemToggle.textContent = systemOpen ? 'Hide details' : 'Details';
      systemToggle.setAttribute('aria-expanded', systemOpen ? 'true' : 'false');
    }
    systemDetail.hidden = !systemOpen;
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
      renderSystemStrip();
    }, function () { markSystemStale(); });
  }
  if (systemToggle) systemToggle.onclick = function () { systemOpen = !systemOpen; renderSystemStrip(); };
  renderSystemStrip();
`

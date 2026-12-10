import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { listProcesses } from '../platform/processes.js'
import type { LoopbackEndpoint } from './forward.js'

export type { LoopbackEndpoint }

/**
 * The loopback ports the programs that started Vajra are listening on: `--allow-parent-loopback`.
 *
 * A program that runs an agent through Vajra often gives the agent a URL back to itself on 127.0.0.1 after
 * the agent has started (T3 Code hands Claude its MCP endpoint, `http://127.0.0.1:<its own port>/mcp`, over
 * stdin). The port cannot be named when the wrapper is written, but it is a port the caller itself listens
 * on, so it can be found: walk up from this process through its ancestors and collect each one's listening
 * TCP sockets on 127.0.0.1 or ::1. Only ancestors are looked at, never an arbitrary process on the machine,
 * so this opens the services of the program that asked for the agent and nothing else. The family is kept
 * with each port: an ancestor listening only on [::1] opens only [::1] on the port, never 127.0.0.1 there,
 * where an unrelated service could be listening instead.
 *
 * Linux only (it reads /proc/net/tcp and the ancestors' fd tables, which are readable for the same user).
 */
export interface ParentLoopbackOptions {
  procRoot?: string
  /** How far up to look; a wrapper chain is short, and pid 1 is never included. */
  maxDepth?: number
}

/** Socket inodes in LISTEN state on IPv4 or IPv6 loopback, with their exact (family, port) endpoints. */
function listeningLoopback(procRoot: string): Map<string, LoopbackEndpoint> {
  const found = new Map<string, LoopbackEndpoint>()
  const read = (file: string, family: LoopbackEndpoint['family'], loopback: (address: string) => boolean): void => {
    let text: string
    try { text = readFileSync(`${procRoot}/net/${file}`, 'utf-8') } catch { return }
    for (const line of text.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/)
      // sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode
      if (fields.length < 10 || fields[3] !== '0A') continue
      const [address, portHex] = (fields[1] ?? '').split(':')
      if (address === undefined || portHex === undefined || !loopback(address)) continue
      const port = parseInt(portHex, 16)
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue
      found.set(fields[9] as string, { port, family })
    }
  }
  // 127.0.0.1 in /proc's little-endian hex; ::1 likewise.
  read('tcp', 4, address => address === '0100007F')
  read('tcp6', 6, address => address === '00000000000000000000000001000000')
  return found
}

function socketInodes(procRoot: string, pid: number): Set<string> {
  const inodes = new Set<string>()
  let fds: string[]
  try { fds = readdirSync(`${procRoot}/${pid}/fd`) } catch { return inodes }
  for (const fd of fds) {
    try {
      const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(`${procRoot}/${pid}/fd/${fd}`))
      if (match) inodes.add(match[1] as string)
    } catch { /* closed meanwhile */ }
  }
  return inodes
}

/**
 * Service managers and container inits. Orphans are adopted by them (a `systemd --user` is a subreaper, not pid 1), so a
 * wrapper whose real parent has gone, and every program started from a desktop terminal, has one above it. They hold the
 * listening sockets of the socket-activated services they manage, which are not services of the program that asked for
 * the agent. The walk stops at one: nothing from there up is an ancestor in the sense of the flag.
 */
const SERVICE_MANAGERS = new Set(['systemd', 'init', 'launchd', 'upstart', 'tini', 'dumb-init', 'catatonit'])

/**
 * The exact loopback endpoints (family and port) the programs that started Vajra are listening on.
 * Both families are returned when an ancestor listens on both at the same port; neither is ever
 * substituted for the other.
 */
export function parentLoopbackPorts(pid: number = process.pid, options: ParentLoopbackOptions = {}): LoopbackEndpoint[] {
  const procRoot = options.procRoot ?? '/proc'
  const listening = listeningLoopback(procRoot)
  if (listening.size === 0) return []
  const processes = listProcesses(procRoot)
  const parent = new Map(processes.map(entry => [entry.pid, entry.ppid]))
  const names = new Map(processes.map(entry => [entry.pid, entry.name]))
  const endpoints = new Map<string, LoopbackEndpoint>()
  let current = parent.get(pid)
  for (let depth = 0; depth < (options.maxDepth ?? 8) && current !== undefined && current > 1; depth++) {
    if (SERVICE_MANAGERS.has(names.get(current) ?? '')) break
    for (const inode of socketInodes(procRoot, current)) {
      const endpoint = listening.get(inode)
      if (endpoint !== undefined) endpoints.set(`${endpoint.family}:${endpoint.port}`, endpoint)
    }
    current = parent.get(current)
  }
  return [...endpoints.values()].sort((a, b) => a.port - b.port || a.family - b.family)
}

/** The port numbers only, deduped across families: the thin compatibility form for port-only callers. */
export function parentLoopbackPortNumbers(pid: number = process.pid, options: ParentLoopbackOptions = {}): number[] {
  return [...new Set(parentLoopbackPorts(pid, options).map(endpoint => endpoint.port))].sort((a, b) => a - b)
}

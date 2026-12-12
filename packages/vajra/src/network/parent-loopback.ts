import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { listProcesses } from '../platform/processes.js'
import type { LoopbackEndpoint } from './forward.js'

export type { LoopbackEndpoint }

// Only ancestors are looked at, never an arbitrary process: this opens the services of the program that asked for the agent and nothing else.
// Family is kept with each port: an ancestor listening only on [::1] opens only [::1] on that port, never 127.0.0.1 there.
export interface ParentLoopbackOptions {
  procRoot?: string
  maxDepth?: number
}

function listeningLoopback(procRoot: string): Map<string, LoopbackEndpoint> {
  const found = new Map<string, LoopbackEndpoint>()
  const read = (file: string, family: LoopbackEndpoint['family'], loopback: (address: string) => boolean): void => {
    let text: string
    try { text = readFileSync(`${procRoot}/net/${file}`, 'utf-8') } catch { return }
    for (const line of text.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/)
      if (fields.length < 10 || fields[3] !== '0A') continue
      const [address, portHex] = (fields[1] ?? '').split(':')
      if (address === undefined || portHex === undefined || !loopback(address)) continue
      const port = parseInt(portHex, 16)
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue
      found.set(fields[9] as string, { port, family })
    }
  }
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
    } catch {   }
  }
  return inodes
}

// Service managers and container inits hold socket-activated services that are not the asking program's, and orphans above a desktop terminal land there: the walk stops at one.
const SERVICE_MANAGERS = new Set(['systemd', 'init', 'launchd', 'upstart', 'tini', 'dumb-init', 'catatonit'])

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

export function parentLoopbackPortNumbers(pid: number = process.pid, options: ParentLoopbackOptions = {}): number[] {
  return [...new Set(parentLoopbackPorts(pid, options).map(endpoint => endpoint.port))].sort((a, b) => a - b)
}

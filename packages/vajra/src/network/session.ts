import { chmodSync, mkdtempSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { removeTree } from '../session/remove-tree.js'
import { removeIfKilled } from '../session/reaper.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isValidLiveAllowEntry,
  startEgressProxy,
  type Connector,
  type EgressProxy,
  type EgressProxyOptions,
  type ProxyDecision,
  type ProxyTraffic,
  type Resolver,
} from './proxy.js'
import type { LoopbackEndpoint } from './forward.js'
import { networkAllowHint, shortNetworkReason } from '../guard/network-policy.js'

// The directory must be private (0700, owned by this user): another local user able to connect to the proxy socket would make the restricted policy meaningless, so XDG_RUNTIME_DIR is used only when already private.

export interface NetworkDenial {
  host: string
  port: number
  kind: 'denied' | 'failed'
  reason: string
  at: number
}

export interface NetworkSession {
  readonly socketPath: string
  readonly allow: readonly string[]
  readonly denials: readonly NetworkDenial[]
  readonly learning: boolean
  readonly learned: readonly string[]
  addAllow(entries: readonly string[]): void
  removeAllow(entries: readonly string[]): void
  close(): Promise<void>
  closeSync(): void
}

export interface NetworkSessionOptions {
  allow: readonly string[]
  learn?: boolean
  learned?: Set<string>
  loopbackPorts?: readonly (number | LoopbackEndpoint)[]
  onDecision?: (decision: ProxyDecision) => void
  onTraffic?: (traffic: ProxyTraffic) => void
  resolver?: Resolver
  connector?: Connector
  write?: (line: string) => void
  agent?: string
  runtimeBase?: string
  startProxy?: (options: EgressProxyOptions) => Promise<EgressProxy>
}

/** The longest Unix socket path used, kept under Linux's 108-byte Unix socket path limit with room to spare. */
const SOCKET_PATH_LIMIT = 100

const MAX_DENIALS = 50

function uid(): number | undefined {
  return process.getuid?.()
}

export function isPrivateDirectory(path: string): boolean {
  try {
    const info = statSync(path)
    return info.isDirectory() && (info.mode & 0o077) === 0 && (uid() === undefined || info.uid === uid())
  } catch {
    return false
  }
}

export function prepareRuntimeDirectory(base?: string): string {
  let parent: string
  if (base !== undefined) {
    if (!isPrivateDirectory(base)) {
      throw new Error(`refusing restricted networking: ${base} is not a private directory owned by this user`)
    }
    parent = base
  } else {
    const xdg = process.env.XDG_RUNTIME_DIR
    // A Unix socket path is limited to about 108 bytes, and a long TMPDIR would make the proxy refuse to start, which restricted mode cannot afford: take the first candidate the socket fits in.
    const candidates = [xdg !== undefined && isPrivateDirectory(xdg) ? xdg : tmpdir(), tmpdir(), '/tmp']
    const fits = (dir: string): boolean => Buffer.byteLength(join(dir, 'vajra-net-XXXXXX', 'egress.sock')) <= SOCKET_PATH_LIMIT
    parent = candidates.find(fits) ?? '/tmp'
  }

  let directory: string
  try {
    directory = mkdtempSync(join(parent, 'vajra-net-'))
    chmodSync(directory, 0o700)
  } catch (error) {
    throw new Error(`refusing restricted networking: cannot make a private runtime directory under ${parent}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isPrivateDirectory(directory)) {
    rmSync(directory, { recursive: true, force: true })
    throw new Error(`refusing restricted networking: the runtime directory ${directory} is not private and owned by this user`)
  }
  return directory
}

export async function startNetworkSession(options: NetworkSessionOptions): Promise<NetworkSession> {
  const directory = prepareRuntimeDirectory(options.runtimeBase)
  const socketPath = join(directory, 'egress.sock')
  const forgetKilled = removeIfKilled([directory])
  const write = options.write ?? (() => {})
  const denials: NetworkDenial[] = []
  const reported = new Set<string>()
  let hinted = false
  let closed = false
  let proxyLost = false

  const learned = options.learned ?? new Set<string>()
  const reportDenial = (decision: ProxyDecision): void => {
    try { options.onDecision?.(decision) } catch {}
    if (decision.allowed) {
      if (options.learn === true) learned.add(`${decision.host}:${decision.port}`)
      return
    }
    const kind = decision.kind === 'failed' ? 'failed' : 'denied'
    denials.push({ host: decision.host, port: decision.port, kind, reason: decision.reason, at: Date.now() })
    if (denials.length > MAX_DENIALS) denials.shift()
    const key = decision.host === '' ? `request:${decision.reason}` : `${kind}:${decision.host}:${decision.port}`
    if (reported.has(key)) return
    reported.add(key)
    const target = decision.host === '' ? 'request' : `${decision.host}:${decision.port}`
    write(`vajra: network denied ${target} (${shortNetworkReason(decision.reason)})\n`)
    if (!hinted && kind === 'denied' && decision.host !== '') {
      hinted = true
      write(`vajra: ${networkAllowHint(options.agent ?? 'default', `${decision.host}:${decision.port}`)}\n`)
    }
  }

  const startProxy = options.startProxy ?? startEgressProxy
  let proxy: EgressProxy
  try {
    proxy = await startProxy({
      socketPath,
      allow: options.allow,
      ...(options.learn === true ? { learn: true } : {}),
      ...(options.loopbackPorts !== undefined && options.loopbackPorts.length > 0 ? { loopbackPorts: options.loopbackPorts.map(entry => typeof entry === 'number' ? entry : { port: entry.port, family: entry.family }) } : {}),
      ...(options.resolver ? { resolver: options.resolver } : {}),
      ...(options.connector ? { connector: options.connector } : {}),
      onDecision: reportDenial,
      ...(options.onTraffic ? { onTraffic: options.onTraffic } : {}),
      onUnexpectedClose: () => {
        // The shell keeps its private namespace with no route out; opening anything would turn a broken proxy into an unrestricted session, so this only reports.
        if (proxyLost || closed) return
        proxyLost = true
        write('vajra: network: the egress proxy stopped; the shell stays isolated with no network route\n')
      },
    })
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    forgetKilled()
    throw new Error(`refusing restricted networking: the egress proxy could not start: ${error instanceof Error ? error.message : String(error)}`)
  }

  const closeSync = (): void => {
    if (closed) return
    closed = true
    try { unlinkSync(socketPath) } catch {}
    // The inbound directory is writable by the confined program, which can chmod it to 0 (Landlock does not mediate chmod); removeTree gives the modes back so a hostile mode cannot crash teardown.
    if (!removeTree(directory)) write(`vajra: warning: could not remove the proxy runtime directory ${directory}\n`)
    forgetKilled()
  }

  let effective = [...options.allow]
  return {
    socketPath,
    get allow(): readonly string[] { return [...effective] },
    addAllow(entries: readonly string[]): void {
      if (closed) return
      proxy.addAllow(entries)
      for (const entry of entries) if (isValidLiveAllowEntry(entry) && !effective.includes(entry)) effective.push(entry)
    },
    removeAllow(entries: readonly string[]): void {
      if (closed) return
      proxy.removeAllow(entries)
      effective = effective.filter(entry => !entries.includes(entry))
    },
    denials,
    learning: options.learn === true,
    get learned(): readonly string[] { return [...learned] },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      try { await proxy.close() } catch {}
      if (!removeTree(directory)) write(`vajra: warning: could not remove the proxy runtime directory ${directory}\n`)
      forgetKilled()
    },
    closeSync,
  }
}

// A restart closes the old proxy and socket before a new proxy is started: there is never a moment in which a running shell can use the previous allowlist.
export class NetworkSessionManager {
  private session: NetworkSession | null = null
  private readonly learnedHosts = new Set<string>()

  get learned(): readonly string[] {
    return [...this.learnedHosts]
  }

  get current(): NetworkSession | null {
    return this.session
  }

  async start(options: NetworkSessionOptions): Promise<NetworkSession> {
    if (this.session !== null) await this.close()
    this.session = await startNetworkSession(options.learn === true ? { ...options, learned: this.learnedHosts } : options)
    return this.session
  }

  addAllow(entries: readonly string[]): boolean {
    if (this.session === null) return false
    this.session.addAllow(entries)
    return true
  }

  removeAllow(entries: readonly string[]): boolean {
    if (this.session === null) return false
    this.session.removeAllow(entries)
    return true
  }

  async restart(options: NetworkSessionOptions): Promise<NetworkSession> {
    await this.close()
    return this.start(options)
  }

  async close(): Promise<void> {
    const session = this.session
    this.session = null
    if (session !== null) await session.close()
  }

  closeSync(): void {
    const session = this.session
    this.session = null
    session?.closeSync()
  }
}

import { chmodSync, mkdtempSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { removeTree } from '../session/remove-tree.js'
import { removeIfKilled } from '../session/reaper.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  startEgressProxy,
  type Connector,
  type EgressProxy,
  type EgressProxyOptions,
  type ProxyDecision,
  type Resolver,
} from './proxy.js'
import type { LoopbackEndpoint } from './forward.js'

/**
 * The host half of restricted networking: a private runtime directory, the egress proxy
 * on a Unix socket inside it, and the developer-facing reports for what the proxy denied.
 *
 * The directory must be private (0700, owned by this user). A restricted shell's policy is
 * only meaningful if no other local user can connect to the proxy socket, so an
 * environment-supplied XDG_RUNTIME_DIR is used only when it is already private; otherwise
 * a fresh directory is made under the OS temporary directory.
 */

export interface NetworkDenial {
  host: string
  port: number
  /**
   * Whether policy refused this target (`denied`) or the target was already allowed and
   * failed upstream (`failed`). Only a denial can be cured by adding the host to the
   * allowlist, so the panel offers an Allow button only for that kind.
   */
  kind: 'denied' | 'failed'
  reason: string
  /** When this denial was recorded, in milliseconds since the epoch; the panel shows the most recent. */
  at: number
}

export interface NetworkSession {
  /** Host path of the proxy socket. The view mounts only its directory. */
  readonly socketPath: string
  /** The effective exact `host:port` entries the proxy applies. */
  readonly allow: readonly string[]
  /** A bounded, newest-last history of refused and failed decisions. */
  readonly denials: readonly NetworkDenial[]
  /** True when this session is learning: every `host:443` it let through is in `learned`. */
  readonly learning: boolean
  /** The distinct `host:port` targets a learning session let through, in the order first seen. */
  readonly learned: readonly string[]
  /** Allow more exact entries from the next connection on, with no restart (see EgressProxy.addAllow). `allow` follows. */
  addAllow(entries: readonly string[]): void
  close(): Promise<void>
  /** Synchronous best-effort teardown for an `exit` handler. */
  closeSync(): void
}

export interface NetworkSessionOptions {
  allow: readonly string[]
  /** Learning mode (see EgressProxyOptions.learn): allow any host on port 443 and record each one. */
  learn?: boolean
  /** Hosts already learned in this run, kept across a restart so the final report covers the whole run. */
  learned?: Set<string>
  /** Exact host loopback (family, port) pairs the shell may reach through the proxy (`--allow-loopback`, `--allow-parent-loopback`). */
  loopbackPorts?: readonly (number | LoopbackEndpoint)[]
  /** Called for every proxy decision, allowed ones included, for the session's activity record. */
  onDecision?: (decision: ProxyDecision) => void
  resolver?: Resolver
  connector?: Connector
  /** Where developer-facing denial and proxy-loss lines are written. */
  write?: (line: string) => void
  /** The one agent this session runs, so the first-denial hint is a command that can be pasted as it is. */
  agent?: string
  /**
   * Use this directory instead of choosing one. It must already be private and owned
   * by this user; this exists so a refusal test can prove a shared directory is not reused.
   */
  runtimeBase?: string
  /**
   * Inject a different proxy starter. This exists for refusal tests: a proxy that
   * cannot start must stop restricted mode before any shell exists.
   */
  startProxy?: (options: EgressProxyOptions) => Promise<EgressProxy>
}

/** The longest Unix socket path used, kept under the platform limit (104 on macOS, 108 on Linux) with room to spare. */
const SOCKET_PATH_LIMIT = 100

/** How many denials are kept for tests and a later status view; the terminal sees one line per target. */
const MAX_DENIALS = 50

function uid(): number | undefined {
  return process.getuid?.()
}

/** A directory that only this user can enter. */
export function isPrivateDirectory(path: string): boolean {
  try {
    const info = statSync(path)
    return info.isDirectory() && (info.mode & 0o077) === 0 && (uid() === undefined || info.uid === uid())
  } catch {
    return false
  }
}

/**
 * Make a fresh 0700 directory for this session's socket. `base` exists only so a test can
 * prove that a directory which is not private is refused instead of silently reused.
 */
export function prepareRuntimeDirectory(base?: string): string {
  let parent: string
  if (base !== undefined) {
    if (!isPrivateDirectory(base)) {
      throw new Error(`refusing restricted networking: ${base} is not a private directory owned by this user`)
    }
    parent = base
  } else {
    const xdg = process.env.XDG_RUNTIME_DIR
    // The temp directory is shared, but mkdtemp below makes a 0700 child there. Using
    // XDG_RUNTIME_DIR keeps the socket out of the shared /tmp when the session has one.
    // A Unix socket path is limited to about 108 bytes, and a long TMPDIR (a deep home, a
    // name with many characters) would make the proxy refuse to start, which restricted
    // mode, now the default, cannot afford: take the first candidate the socket fits in.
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

/** A readable one-phrase reason for the terminal, so the developer can act on it. */
function shortReason(decision: ProxyDecision): string {
  const reason = decision.reason
  if (/add it to the network allowlist/.test(reason)) return 'not in the allowlist'
  if (/only TCP 443/.test(reason)) return 'only port 443 is permitted'
  if (/resolved to a loopback, private, link-local or special-use address/.test(reason)) return 'resolved to a blocked address'
  if (/IP-literal CONNECT targets/.test(reason)) return 'IP-literal targets are denied'
  if (/Could not resolve/.test(reason)) return 'could not resolve'
  if (/Could not connect/.test(reason)) return 'could not connect'
  if (/connection limit/.test(reason)) return 'the proxy is at its connection limit'
  return reason.replace(/\.$/, '')
}

export async function startNetworkSession(options: NetworkSessionOptions): Promise<NetworkSession> {
  const directory = prepareRuntimeDirectory(options.runtimeBase)
  const socketPath = join(directory, 'egress.sock')
  // If Vajra is killed before it can close the session, the socket directory would stay in the runtime directory for
  // good: a helper removes it once this process is gone.
  const forgetKilled = removeIfKilled([directory])
  const write = options.write ?? (() => {})
  const denials: NetworkDenial[] = []
  const reported = new Set<string>()
  let hinted = false
  let closed = false
  let proxyLost = false

  const learned = options.learned ?? new Set<string>()
  const reportDenial = (decision: ProxyDecision): void => {
    try { options.onDecision?.(decision) } catch { /* recording must never take the proxy down */ }
    if (decision.allowed) {
      if (options.learn === true) learned.add(`${decision.host}:${decision.port}`)
      return
    }
    // The one place the proxy's structured outcome becomes the log's kind: a decision
    // without it (an injected starter from before the field existed) keeps the old
    // meaning of this log, which only ever held policy refusals.
    const kind = decision.kind === 'failed' ? 'failed' : 'denied'
    denials.push({ host: decision.host, port: decision.port, kind, reason: decision.reason, at: Date.now() })
    if (denials.length > MAX_DENIALS) denials.shift()
    // One line per target and kind, however often the agent retries it. The in-memory log
    // keeps the detail for a test or a future status view.
    const key = decision.host === '' ? `request:${decision.reason}` : `${kind}:${decision.host}:${decision.port}`
    if (reported.has(key)) return
    reported.add(key)
    const target = decision.host === '' ? 'request' : `${decision.host}:${decision.port}`
    write(`vajra: network denied ${target} (${shortReason(decision)})\n`)
    // Said once per session, at the first refusal: the network is restricted by default, so the first denial
    // is where a developer needs to learn how to let a host through, or how to turn the restriction off.
    if (!hinted && kind === 'denied' && decision.host !== '') {
      hinted = true
      write(`vajra: to allow ${decision.host}:${decision.port} for good: vajra config set ${options.agent ?? '<agent>'} network.allow ${decision.host}:${decision.port}; for this run only: --network open\n`)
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
      onUnexpectedClose: () => {
        // The shell keeps its private namespace with no route out. Opening anything
        // would turn a broken proxy into an unrestricted session, so this only reports.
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
    try { unlinkSync(socketPath) } catch { /* already gone */ }
    // The inbound directory is writable by the confined program, which can chmod it to 0 (Landlock does not
    // mediate chmod); removeTree gives the modes back so a hostile mode cannot crash the teardown.
    if (!removeTree(directory)) write(`vajra: warning: could not remove the proxy runtime directory ${directory}\n`)
    forgetKilled()
  }

  const effective = [...options.allow]
  return {
    socketPath,
    get allow(): readonly string[] { return [...effective] },
    addAllow(entries: readonly string[]): void {
      if (closed) return
      proxy.addAllow(entries)
      for (const entry of entries) if (!effective.includes(entry)) effective.push(entry)
    },
    denials,
    learning: options.learn === true,
    get learned(): readonly string[] { return [...learned] },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      try { await proxy.close() } catch { /* teardown is best effort */ }
      if (!removeTree(directory)) write(`vajra: warning: could not remove the proxy runtime directory ${directory}\n`)
      forgetKilled()
    },
    closeSync,
  }
}

/**
 * Owns the session across shell restarts. A restart closes the old proxy and socket
 * before a new proxy, from the newly validated policy, is started. There is never a
 * moment in which a running shell can use the previous allowlist.
 */
export class NetworkSessionManager {
  private session: NetworkSession | null = null
  /** Hosts a learning session let through, kept across restarts so the end-of-run report is complete. */
  private readonly learnedHosts = new Set<string>()

  /** Everything learned so far in this run, in the order first seen. */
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

  /** Allow more entries on the running session with no restart. False when no session is running. */
  addAllow(entries: readonly string[]): boolean {
    if (this.session === null) return false
    this.session.addAllow(entries)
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

import { Command } from 'commander'
import { realpathSync, statSync } from 'node:fs'
import { OpencodeBroker, parseBrokerListen, BrokerRefusal } from './opencode-broker-proxy.js'
import { isSystemDir } from './project-root.js'
import { parseLoopbackEndpoint, type LoopbackEndpoint } from '../network/forward.js'
import { briefSafe } from './display.js'

/**
 * `vajra opencode-broker`: a loopback proxy in front of one confined
 * `opencode serve` child per directory, so a host program that talks to a
 * single shared OpenCode server over HTTP (T3 Code, with its external
 * `serverUrl` pointed here) gets a separate Vajra sandbox per thread
 * directory instead. See docs/t3-opencode-per-thread.md for the measured
 * routing rules and docs/cli.md for the flags. The password arrives only
 * through the environment variable named by --password-env; it is never a
 * command-line value and never printed.
 */

interface BrokerCliOptions {
  listen: string
  root?: string[]
  idleTimeout: string
  passwordEnv: string
  allowLoopback?: string[]
}

function collectRoot(value: string, previous: string[]): string[] {
  return [...previous, value]
}

function collectValue(value: string, previous: string[] = []): string[] {
  return [...previous, value]
}

function refusal(message: string): number {
  process.stderr.write(`vajra: opencode-broker: ${briefSafe(message, 1000)}\n`)
  return 125
}

/** Validate one --root and return its canonical path. The root itself may be a parent of projects; per-request directories still cannot be $HOME, /, or a system directory. */
function canonicalRoot(value: string): string {
  let canonical: string
  try {
    canonical = realpathSync(value)
  } catch {
    throw new BrokerRefusal(125, `--root ${value}: no such directory`)
  }
  let isDir = false
  try { isDir = statSync(canonical).isDirectory() } catch { isDir = false }
  if (!isDir) throw new BrokerRefusal(125, `--root ${value}: not a directory`)
  if (canonical === '/' || isSystemDir(canonical)) {
    throw new BrokerRefusal(125, `--root ${value}: refusing a system directory as a root; name the parent of the project directories instead`)
  }
  return canonical
}

export async function runOpencodeBroker(options: BrokerCliOptions): Promise<number> {
  // Pure value validation first (listen shape, password-env name, idle timeout, loopback
  // ports), then the filesystem (roots) and the environment (the password itself): a bad
  // value must be named for what it is, not masked by whichever unrelated setup check
  // happened to run first.
  let listen: { host: string; port: number }
  try {
    listen = parseBrokerListen(options.listen)
  } catch (e) {
    if (e instanceof BrokerRefusal) return refusal(e.message)
    throw e
  }

  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.passwordEnv)) {
    return refusal(`--password-env ${options.passwordEnv}: not a valid environment variable name`)
  }

  const idleSeconds = Number(options.idleTimeout)
  if (!Number.isFinite(idleSeconds) || idleSeconds < 0) {
    return refusal(`--idle-timeout ${options.idleTimeout}: expected a non-negative number of seconds (0 disables reaping)`)
  }

  // Each child keeps the restricted network, so it cannot reach T3 Code's own MCP endpoint (a port on the
  // host loopback) unless the operator names it. `--allow-parent-loopback` cannot find it: T3 is not an
  // ancestor of the broker's children. Only the exact ports named here become reachable, in every child.
  const allowLoopback: LoopbackEndpoint[] = []
  for (const text of options.allowLoopback ?? []) {
    try { allowLoopback.push(parseLoopbackEndpoint(text, '--allow-loopback')) } catch (e) { return refusal(e instanceof Error ? e.message : String(e)) }
    // The broker's own port would hand a child the one door that routes to every other directory, in
    // either family: the broker may itself listen on ::1, and a port is refused whole rather than by family.
    if (allowLoopback[allowLoopback.length - 1]?.port === listen.port) return refusal(`--allow-loopback ${text}: that is the broker's own listen port; a child must not reach the broker`)
  }

  let roots: string[]
  try {
    if (!options.root || options.root.length === 0) {
      return refusal('at least one --root <dir> is required: only directories under a root may be given a child sandbox')
    }
    roots = options.root.map(canonicalRoot)
  } catch (e) {
    if (e instanceof BrokerRefusal) return refusal(e.message)
    throw e
  }

  const password = process.env[options.passwordEnv]
  if (!password) {
    return refusal(`environment variable ${options.passwordEnv} is not set or is empty; the broker refuses to run without a password (set it, then set the same value as the server password in T3 Code)`)
  }

  const broker = new OpencodeBroker({
    roots,
    password,
    passwordEnvName: options.passwordEnv,
    idleTimeoutMs: Math.round(idleSeconds * 1000),
    allowLoopbackPorts: allowLoopback,
  })

  let signalExit: number | null = null
  let resolveStopped: () => void = () => {}
  const stopped = new Promise<void>(r => { resolveStopped = r })
  const onSignal = (signal: NodeJS.Signals): void => {
    if (signalExit !== null) {
      // A second signal while children are stopping means stop waiting.
      process.exit(128 + (signal === 'SIGINT' ? 2 : signal === 'SIGTERM' ? 15 : 1))
    }
    signalExit = 128 + (signal === 'SIGINT' ? 2 : signal === 'SIGTERM' ? 15 : 1)
    resolveStopped()
  }
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)
  process.on('SIGHUP', onSignal)

  try {
    const bound = await broker.listen(listen.host, listen.port)
    process.stderr.write(`vajra: opencode-broker: listening on http://${bound.host}:${bound.port} (${roots.length} root${roots.length === 1 ? '' : 's'}; idle timeout ${idleSeconds === 0 ? 'off' : `${idleSeconds}s`})\n`)
    await stopped
    return signalExit ?? 0
  } catch (e) {
    if (e instanceof BrokerRefusal) return refusal(e.message)
    process.stderr.write(`vajra: opencode-broker: ${e instanceof Error ? e.message : String(e)}\n`)
    return 1
  } finally {
    process.off('SIGTERM', onSignal)
    process.off('SIGINT', onSignal)
    process.off('SIGHUP', onSignal)
    await broker.close()
  }
}

export function opencodeBrokerCommand(): Command {
  return new Command('opencode-broker')
    .description('Broker for OpenCode: one confined opencode serve child per directory, routed by the request directory (for T3 Code per-thread confinement)')
    .allowExcessArguments(false)
    .option('--listen <host:port>', 'Loopback address to listen on', '127.0.0.1:0')
    .option('--root <dir>', 'A directory every request directory must lie inside; repeatable, at least one required', collectRoot, [])
    .option('--idle-timeout <seconds>', 'Reap a child this long after its last request; 0 disables', '300')
    .option('--allow-loopback <port>', 'Let every confined child reach this port on the host\'s 127.0.0.1, or [::1]:<port> for the host\'s ::1, for example the port of the T3 Code server whose MCP endpoint the thread needs (repeatable)', collectValue)
    .option('--password-env <name>', 'Environment variable holding the broker password (the value T3 Code sends as its server password)', 'OPENCODE_PASSWORD')
    .action(async (options: BrokerCliOptions) => {
      process.exitCode = await runOpencodeBroker(options)
    })
}

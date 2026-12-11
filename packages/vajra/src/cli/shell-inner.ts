#!/usr/bin/env node
import '@codekalakaars/vajra-sandbox/platform-guard'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { runGuarded } from '../guard/launch.js'
import type { GuardPolicy } from '../guard/policy.js'
// The relay and the port forwarders are started (and the relay and ecosystem helpers loaded) only when a
// restricted socket was passed (below): an open run starts this process for every command too, and loading
// them would be pure startup cost there. forward.js is light (node:net only) and its endpoint parsing runs here.
import type { Relay } from '../network/relay.js'
import { dedupeLoopbackEndpoints, type Forwarder, type LoopbackEndpoint, type LoopbackFamily } from '../network/forward.js'
import { SANDBOX_INBOUND_DIR } from '../view/launch.js'
import { cacheEnvironment } from '../session/caches.js'
import { SHIM_DIR } from '../session/notice.js'
import { startWith } from '../session/resume.js'
import { timingMark, timingMeasureAsync } from '../timing.js'
import { cleanSessionName, defaultSessionName, sessionBashPromptCommand, sessionPrompt } from '../activity/name.js'
import { joinSessionCgroup, SANDBOX_CGROUP_DIR, SESSION_CGROUP_NAME } from '../session/cgroup.js'

timingMark('inner-imports')

// Runs inside the bubblewrap view. It applies Landlock and the seccomp filter and then
// starts the person's shell, so everything the shell starts is confined by all three.
const projectDir = process.argv[2]
const hiddenByView: unknown = JSON.parse(process.argv[3] ?? '[]')
const resumeWith: unknown = JSON.parse(process.argv[4] ?? '[]')
const cacheDir = process.argv[5] || undefined
const tmpDir = process.argv[6] || undefined
const grantPolicy: GuardPolicy | undefined = process.argv[7] ? JSON.parse(process.argv[7]) as GuardPolicy : undefined
// Restricted mode passes the in-view egress socket and the effective allow list. An
// empty path is open mode, which keeps exactly the old launch.
const networkSocket = process.argv[8] || ''
const rawNetworkAllow: unknown = JSON.parse(process.argv[9] ?? '[]')
const networkAllow = Array.isArray(rawNetworkAllow) ? rawNetworkAllow.filter((entry): entry is string => typeof entry === 'string') : []
// A direct run passes the whole argv to start instead of the shell. It is empty for a shell,
// so the existing path below is unchanged.
const rawDirectCommand: unknown = JSON.parse(process.argv[10] ?? '[]')
const directCommand = Array.isArray(rawDirectCommand) ? rawDirectCommand.filter((word): word is string => typeof word === 'string') : []
// Trailing arguments from prepareLaunch: an in-memory preset policy (if one
// applies), the command's working directory, the headless flag, and whether
// the outer process's one status line already named the network mode.
// Older launches without them keep the file policy, the project root, and
// the interactive signal behaviour.
const rawPresetPolicy = process.argv[11] ?? ''
const presetPolicy: unknown = rawPresetPolicy === '' ? undefined : JSON.parse(rawPresetPolicy)
const workingDir = process.argv[12] || undefined
const headless = process.argv[13] === '1'
const quietStatus = process.argv[14] === '1'
// `--trace`: the inherited trace-socket fd the outer process passed through
// bubblewrap as fd 3, and whether read opens are recorded too (argv 15/16).
const traceSocketFd = process.argv[15] || ''
const traceReads = process.argv[16] === '1'
// Loopback forwarding (argv 17/18): host loopback ports this restricted shell may reach, and ports of its own
// servers the host reaches. Both empty in open mode and for older launches.
const portList = (raw: string | undefined): number[] => {
  try {
    const parsed: unknown = JSON.parse(raw ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((port): port is number => Number.isInteger(port) && port > 0 && port < 65536) : []
  } catch { return [] }
}
const loopbackEndpoints: LoopbackEndpoint[] = (() => {
  try {
    const parsed: unknown = JSON.parse(process.argv[17] ?? '[]')
    if (!Array.isArray(parsed)) return []
    const endpoints: LoopbackEndpoint[] = []
    for (const entry of parsed) {
      // A bare number is a family-4 pair, for launches written before endpoints carried their family.
      if (typeof entry === 'number' && Number.isInteger(entry) && entry > 0 && entry < 65536) endpoints.push({ port: entry, family: 4 })
      else if (entry !== null && typeof entry === 'object') {
        const { port, family } = entry as { port?: unknown; family?: unknown }
        if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 && (family === 4 || family === 6)) {
          endpoints.push({ port, family: family as LoopbackFamily })
        }
      }
    }
    return dedupeLoopbackEndpoints(endpoints)
  } catch { return [] }
})()
const publishPorts = portList(process.argv[18])
// The session name for the plain shell's prompt (argv 19, added last so older
// launches without it keep working): data from the outer process, cleaned
// here as well, and derived when absent.
const sessionName = ((): string => {
  try {
    const parsed: unknown = JSON.parse(process.argv[19] ?? '""')
    const cleaned = cleanSessionName(parsed)
    if (cleaned !== undefined) return cleaned
  } catch { /* fall through to the derived default */ }
  return defaultSessionName(null, projectDir ?? '')
})()
// Exec-only tracing (argv 20, appended after the session name so older launches keep their positions).
const traceExecOnly = process.argv[20] === '1'
// Whether `.vajra.json` existed when the outer process loaded the policy (argv 21, appended the same way;
// older launches omit it and the guard falls back to probing the file as it stands).
const policyFilePresentAtLoad = process.argv[21] === '1' ? true : process.argv[21] === '' ? false : undefined
// The session cgroup to join (argv 22, appended last): a JSON `{dir, name}` naming the bound cgroup
// directory inside the view and the outer process's leaf. Empty (or absent in older launches) means no
// cgroup was asked for. A present but malformed slot refuses below rather than being skipped: the outer
// process asked for kernel limits, and a session without them must not start as if it had them.
const rawCgroupJoin = process.argv[22] ?? ''
const cgroupJoin: { dir: string; name: string } | null = ((): { dir: string; name: string } | null => {
  if (rawCgroupJoin === '') return null
  try {
    const parsed: unknown = JSON.parse(rawCgroupJoin)
    if (parsed === null || typeof parsed !== 'object') return null
    const { dir, name } = parsed as { dir?: unknown; name?: unknown }
    if (dir !== SANDBOX_CGROUP_DIR || typeof name !== 'string' || !SESSION_CGROUP_NAME.test(name)) return null
    return { dir, name }
  } catch { return null }
})()
if (!projectDir) {
  process.stderr.write('vajra: the view was started without a project\n')
  process.exit(2)
}
if (rawCgroupJoin !== '' && cgroupJoin === null) {
  process.stderr.write('vajra: cgroup: the session cgroup slot from the outer process could not be read; refusing to start\n')
  process.exit(125)
}
// Join before Landlock and seccomp are applied (in `runGuarded` below): afterwards the kernel would
// rightly refuse the write, because the confined command is granted nothing at the cgroup path. The
// command this process then spawns inherits the membership, as do its children.
if (cgroupJoin !== null) {
  try {
    joinSessionCgroup(cgroupJoin)
  } catch (error) {
    process.stderr.write(`vajra: cgroup: ${error instanceof Error ? error.message : String(error)}; refusing to start\n`)
    process.exit(125)
  }
}

// The listeners must exist before Landlock and seccomp are applied: after the guard, the
// shell needs a socket it can reach, and the relay's listen/accept/connect are the one
// network path kept open. If they cannot bind, there is no restricted shell to start.
let relay: Relay | null = null
const forwarders: Forwarder[] = []
let networkEnv: NodeJS.ProcessEnv = {}
if (networkSocket !== '') {
  const { startRelay } = await import('../network/relay.js')
  const { inboundSocketName, startInwardListener, startOutwardForward } = await import('../network/forward.js')
  // The named loopback ports are bound before the relay, not after it. The relay's port is
  // chosen by the OS (listen 0), so started first it can be assigned exactly a port named
  // with --allow-loopback, and that port's forwarder then fails EADDRINUSE inside the
  // namespace and the whole session is refused. Bound first, the named ports win and the
  // OS gives the relay a port that is not already bound.
  try {
    // One forwarder per port, carrying every family named for it (both families at one port share the
    // IPv4 listener; each connection is still CONNECTed in the family of the endpoint it belongs to).
    let ipv6FallbackWarned = false
    const byPort = new Map<number, LoopbackFamily[]>()
    for (const endpoint of loopbackEndpoints) byPort.set(endpoint.port, [...(byPort.get(endpoint.port) ?? []), endpoint.family])
    for (const [port, families] of byPort) {
      forwarders.push(await startOutwardForward(port, networkSocket, families, {
        onWarning: line => {
          if (ipv6FallbackWarned) return
          ipv6FallbackWarned = true
          process.stderr.write(line)
        },
      }))
    }
    for (const port of publishPorts) forwarders.push(await startInwardListener(`${SANDBOX_INBOUND_DIR}/${inboundSocketName(port)}`, port))
  } catch (error) {
    process.stderr.write(`vajra: loopback forwarding could not start: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(125)
  }
  try {
    relay = await timingMeasureAsync('inner-relay-start', () => startRelay({ socketPath: networkSocket }))
  } catch (error) {
    process.stderr.write(`vajra: restricted networking could not start the relay: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(125)
  }
  const proxy = `http://127.0.0.1:${relay.port}`
  networkEnv = {
    HTTPS_PROXY: proxy, https_proxy: proxy,
    HTTP_PROXY: proxy, http_proxy: proxy,
    ALL_PROXY: proxy, all_proxy: proxy,
    NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1',
    // Node 24's built-in fetch does not read the proxy variables without this.
    NODE_USE_ENV_PROXY: '1',
  }
}
// The JVM ignores HTTPS_PROXY, so in restricted mode a Maven or Gradle project
// needs the proxy as JVM system properties. Tool-specific variables come first
// (MAVEN_OPTS for Maven; GRADLE_OPTS plus a generated gradle.properties for
// Gradle, whose daemon does the downloading), and JAVA_TOOL_OPTIONS carries
// the same properties so an arbitrary JVM program in a JVM project honours the
// proxy too. JAVA_TOOL_OPTIONS makes every JVM print "Picked up
// JAVA_TOOL_OPTIONS" on stderr; that noise is accepted only here, where the
// project is detected as JVM and the shell is restricted. Open mode and
// non-JVM projects get none of this. cacheEnvironment is spread after
// networkEnv below, so these values are merged with (not overwritten by) the
// cache values such as MAVEN_OPTS=-Dmaven.repo.local=....
const cacheEnvForLaunch: Record<string, string> = cacheDir ? cacheEnvironment(cacheDir) : {}
let jvmEnv: NodeJS.ProcessEnv = {}
if (relay !== null) {
  const { appendJvmOptions, cabalConfigContent, cabalConfigUpgraded, detectEcosystems, gradlePropertiesContent, hasJvmEcosystem, jvmProxyProperties, mavenSettingsContent } = await import('../ecosystems/index.js')
  const detected = detectEcosystems(projectDir)
  // cabal fetches Hackage over plain HTTP by default, which the proxy refuses; give it the HTTPS URL (see cabalConfigContent).
  if (cacheDir && detected.some(entry => entry.id === 'haskell')) {
    const configPath = join(cacheDir, 'cabal', 'config')
    try {
      let existing: string | null = null
      try { existing = readFileSync(configPath, 'utf-8') } catch { /* none yet */ }
      const next = existing === null ? cabalConfigContent() : cabalConfigUpgraded(existing)
      if (next !== null) {
        mkdirSync(join(cacheDir, 'cabal'), { recursive: true })
        writeFileSync(configPath, next)
      }
    } catch (error) {
      process.stderr.write(`vajra: could not write the cabal config for the restricted proxy (${error instanceof Error ? error.message : String(error)}); cabal downloads over plain HTTP will be refused\n`)
    }
  }
  if (hasJvmEcosystem(detected)) {
    const properties = jvmProxyProperties(relay.port)
    jvmEnv.JAVA_TOOL_OPTIONS = appendJvmOptions(process.env.JAVA_TOOL_OPTIONS, properties)
    if (detected.some(entry => entry.id === 'maven')) {
      jvmEnv.MAVEN_OPTS = appendJvmOptions(cacheEnvForLaunch.MAVEN_OPTS ?? process.env.MAVEN_OPTS, properties)
      // Maven's resolver transport ignores the system properties above
      // (measured: it went to direct DNS, so no CONNECT reached the proxy),
      // so restricted mode also generates a settings.xml in the cache and
      // passes it with MAVEN_ARGS (Maven 3.9+). See mavenSettingsContent.
      if (cacheDir) {
        try {
          const m2Dir = join(cacheDir, 'm2')
          mkdirSync(m2Dir, { recursive: true })
          const settingsPath = join(m2Dir, 'settings.xml')
          writeFileSync(settingsPath, mavenSettingsContent(relay.port))
          jvmEnv.MAVEN_ARGS = appendJvmOptions(process.env.MAVEN_ARGS, [`-s ${settingsPath}`])
        } catch (error) {
          process.stderr.write(`vajra: could not write the generated Maven settings.xml for the restricted proxy (${error instanceof Error ? error.message : String(error)}); Maven downloads will fail closed\n`)
        }
      }
    }
    if (detected.some(entry => entry.id === 'gradle')) {
      jvmEnv.GRADLE_OPTS = appendJvmOptions(process.env.GRADLE_OPTS, properties)
      if (cacheDir) {
        try {
          const gradleHome = join(cacheDir, 'gradle')
          mkdirSync(gradleHome, { recursive: true })
          writeFileSync(join(gradleHome, 'gradle.properties'), gradlePropertiesContent(relay.port))
        } catch (error) {
          process.stderr.write(`vajra: could not write the generated gradle.properties for the restricted proxy (${error instanceof Error ? error.message : String(error)}); GRADLE_OPTS and JAVA_TOOL_OPTIONS still carry the proxy properties\n`)
        }
      }
    }
  }
}

// Printed only once the proxy and relay are up and the guard has been applied, and
// before the shell command starts. A setup failure exits before this runs.
const networkBanner = (): void => {
  timingMark('inner-guard-applied')
  // A quiet run already said the network mode in its one status line
  // (headless, or interactive without `--verbose`).
  if (headless || quietStatus) return
  if (networkAllow.includes('*:443')) {
    process.stderr.write('vajra: network: learning: every host on port 443 is allowed and recorded\n')
    return
  }
  process.stderr.write(networkAllow.length === 0
    ? 'vajra: network: restricted: no hosts allowed\n'
    : `vajra: network: restricted to ${networkAllow.join(', ')}\n`)
}

// The person's own startup files are in their home directory, which stays closed to the shell, so
// reading them would only print a "Permission denied" on every start. Skip them, and say in the prompt
// that this shell is a Vajra shell.
const shell = process.env.SHELL || '/bin/sh'
const NO_STARTUP_FILES: Record<string, string[]> = { bash: ['--noprofile', '--norc'], zsh: ['-f'], fish: ['--no-config'] }
const flags = NO_STARTUP_FILES[basename(shell)] ?? []

// After a restart for new rules, an agent that was running in the shell is started again with its own
// "continue" option, and the person lands in the shell when it ends. A shell that cannot be told to do
// this just starts normally. A direct run already receives its whole command, the resume command
// included, so this only applies to the shell path.
const resume = Array.isArray(resumeWith) ? resumeWith.filter((word): word is string => typeof word === 'string') : []
const shellCommand = resume.length > 0 ? startWith(shell, flags, resume) : null
if (resume.length > 0 && shellCommand === null) process.stderr.write(`vajra: ${basename(shell)} cannot be told to resume ${resume[0]}; start it yourself with: ${resume.join(' ')}\n`)

// The tests need to run one command through the whole stack, not an interactive shell. Only the test harness
// sets VAJRA_TEST_COMMAND, and it is removed from the environment below so the command cannot see it.
const { VAJRA_TEST_COMMAND: testCommand, ...inheritedEnv } = process.env
// Pointers to the host's login session name sockets and directories the view does not contain (the
// per-user runtime directory, the session bus, the ssh agent). A tool that finds the variable and then
// fails on the missing path, as the .NET CLI does for /run/user/<uid>, would break for no gain, and the
// socket must stay unreachable anyway. Remove them so the tool falls back to its normal default.
const HOST_SESSION_POINTERS = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK']
const env = Object.fromEntries(Object.entries(inheritedEnv).filter(([name]) => !HOST_SESSION_POINTERS.includes(name)))
const direct = directCommand.length > 0
// Before each prompt, a bash shell is put back on the main screen with its
// cursor shown: a full-screen program killed mid-screen (SIGKILL) cannot
// restore the terminal itself, and the prompt would otherwise be drawn on
// its dead alternate screen with the cursor hidden. The escapes are a no-op
// when no alternate screen is active, and readline re-enables bracketed
// paste for the line being edited right after. A developer's own
// PROMPT_COMMAND, when the environment carried one, runs first and is kept:
// only the prompt re-assertion is skipped then, so their prompt tool is not
// fought. Only on a real terminal: escapes in a pipe would be pure noise.
const promptCommand = ((): string | undefined => {
  if (direct || basename(shell) !== 'bash') return undefined
  const parts: string[] = []
  const existing = env.PROMPT_COMMAND
  if (existing !== undefined && existing !== '') parts.push(existing)
  else parts.push(sessionBashPromptCommand(sessionName))
  if (process.stdout.isTTY === true) parts.push(`printf '\\033[?1049l\\033[?25h\\033[?2004l\\033[?1000l\\033[?1006l\\033[m'`)
  return parts.join('; ')
})()
const command = testCommand !== undefined
  ? ['sh', '-c', testCommand]
  : direct
    ? directCommand
    : [shell, ...(shellCommand ?? flags)]

process.exitCode = await (async (): Promise<number> => {
  try {
    timingMark('inner-guard-start')
    return await runGuarded({
      projectDir,
      command,
      allowRead: [],
      allowWrite: cacheDir ? [cacheDir] : [],
      hiddenByView: Array.isArray(hiddenByView) ? hiddenByView.filter((path): path is string => typeof path === 'string') : [],
      explainPolicyFile: false,
      launcherDirs: [SHIM_DIR],
      grantPolicy,
      tmpDir,
      dryRun: false,
      quiet: true,
      ...(presetPolicy === undefined ? {} : { policyOverride: presetPolicy }),
      ...(policyFilePresentAtLoad === undefined ? {} : { policyFilePresentAtLoad }),
      ...(workingDir === undefined ? {} : { cwd: workingDir }),
      ...(headless ? { headless: true } : {}),
      env: { ...env, ...networkEnv, ...cacheEnvForLaunch, ...jvmEnv, ...(direct ? {} : { PS1: sessionPrompt(sessionName) }), ...(promptCommand === undefined ? {} : { PROMPT_COMMAND: promptCommand }) },
      write: line => process.stderr.write(`${line}\n`),
      ...(relay === null ? {} : { onSandboxApplied: networkBanner }),
      ...(traceSocketFd === '' ? {} : { trace: { socketFd: Number(traceSocketFd), traceReads, ...(traceExecOnly ? { execOnly: true } : {}) } }),
    })
  } finally {
    // The relay belongs to this process; closing it here releases the loopback port as
    // soon as the confined shell ends, including on an error path inside the guard.
    for (const forwarder of forwarders) await forwarder.close()
    if (relay !== null) await relay.close()
    timingMark('inner-done')
  }
})()

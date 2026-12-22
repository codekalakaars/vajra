#!/usr/bin/env node
import '@codekalakaars/vajra-sandbox/platform-guard'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { runGuarded } from '../guard/launch.js'
import type { GuardPolicy } from '../guard/policy.js'
import type { Relay } from '../network/relay.js'
import { dedupeLoopbackEndpoints, type Forwarder, type LoopbackEndpoint, type LoopbackFamily } from '../network/forward.js'
import { SANDBOX_INBOUND_DIR } from '../view/launch.js'
import { cacheEnvironment } from '../session/caches.js'
import { SHIM_DIR } from '../session/notice.js'
import { startWith } from '../session/resume.js'
import { timingMark, timingMeasureAsync } from '../timing.js'
import { cleanSessionName, defaultSessionName, sessionBashPromptCommand, sessionPrompt } from '../activity/name.js'
import { listLines, terminalWidth } from './display.js'
import { joinSessionCgroup, SANDBOX_CGROUP_DIR, SESSION_CGROUP_NAME } from '../session/cgroup.js'

timingMark('inner-imports')

const projectDir = process.argv[2]
const hiddenByView: unknown = JSON.parse(process.argv[3] ?? '[]')
const resumeWith: unknown = JSON.parse(process.argv[4] ?? '[]')
const cacheDir = process.argv[5] || undefined
const tmpDir = process.argv[6] || undefined
const grantPolicy: GuardPolicy | undefined = process.argv[7] ? JSON.parse(process.argv[7]) as GuardPolicy : undefined
const networkSocket = process.argv[8] || ''
const rawNetworkAllow: unknown = JSON.parse(process.argv[9] ?? '[]')
const networkAllow = Array.isArray(rawNetworkAllow) ? rawNetworkAllow.filter((entry): entry is string => typeof entry === 'string') : []
const rawDirectCommand: unknown = JSON.parse(process.argv[10] ?? '[]')
const directCommand = Array.isArray(rawDirectCommand) ? rawDirectCommand.filter((word): word is string => typeof word === 'string') : []
const rawPresetPolicy = process.argv[11] ?? ''
const presetPolicy: unknown = rawPresetPolicy === '' ? undefined : JSON.parse(rawPresetPolicy)
const workingDir = process.argv[12] || undefined
const headless = process.argv[13] === '1'
const quietStatus = process.argv[14] === '1'
const traceSocketFd = process.argv[15] || ''
const traceReads = process.argv[16] === '1'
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
const sessionName = ((): string => {
  try {
    const parsed: unknown = JSON.parse(process.argv[19] ?? '""')
    const cleaned = cleanSessionName(parsed)
    if (cleaned !== undefined) return cleaned
  } catch {}
  return defaultSessionName(null, projectDir ?? '')
})()
const traceExecOnly = process.argv[20] === '1'
const policyFilePresentAtLoad = process.argv[21] === '1' ? true : process.argv[21] === '' ? false : undefined
// Appended last (argv 22) after the policy-file slot, so older launches keep their argv positions; a present but malformed slot refuses rather than starting without the kernel limits that were asked for.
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
// Join before Landlock and seccomp are applied: afterwards the kernel would rightly refuse the write, because the confined command is granted nothing at the cgroup path; the spawned command and its children then inherit the membership.
if (cgroupJoin !== null) {
  try {
    joinSessionCgroup(cgroupJoin)
  } catch (error) {
    process.stderr.write(`vajra: cgroup: ${error instanceof Error ? error.message : String(error)}; refusing to start\n`)
    process.exit(125)
  }
}

// The listeners must exist before Landlock and seccomp are applied: after the guard, the shell needs a socket it can reach, and the relay's listen/accept/connect are the one network path kept open.
let relay: Relay | null = null
const forwarders: Forwarder[] = []
let networkEnv: NodeJS.ProcessEnv = {}
if (networkSocket !== '') {
  const { startRelay } = await import('../network/relay.js')
  const { inboundSocketName, startInwardListener, startOutwardForward } = await import('../network/forward.js')
  // The named loopback ports are bound before the relay, not after it: the relay's OS-chosen port could otherwise be assigned exactly a named --allow-loopback port, and that forwarder would fail EADDRINUSE and refuse the whole session.
  try {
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
    NODE_USE_ENV_PROXY: '1',
  }
}
const cacheEnvForLaunch: Record<string, string> = cacheDir ? cacheEnvironment(cacheDir) : {}
let jvmEnv: NodeJS.ProcessEnv = {}
if (relay !== null) {
  const { appendJvmOptions, cabalConfigContent, cabalConfigUpgraded, detectEcosystems, gradlePropertiesContent, hasJvmEcosystem, jvmProxyProperties, mavenSettingsContent } = await import('../ecosystems/index.js')
  const detected = detectEcosystems(projectDir)
  if (cacheDir && detected.some(entry => entry.id === 'haskell')) {
    const configPath = join(cacheDir, 'cabal', 'config')
    try {
      let existing: string | null = null
      try { existing = readFileSync(configPath, 'utf-8') } catch {}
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

const networkBanner = (): void => {
  timingMark('inner-guard-applied')
  if (headless || quietStatus) return
  if (networkAllow.includes('*:443')) {
    process.stderr.write('vajra: network: learning: every host on port 443 is allowed and recorded\n')
    return
  }
  if (networkAllow.length === 0) {
    process.stderr.write('vajra: network: restricted: no hosts allowed\n')
  } else {
    for (const line of listLines('vajra: network: restricted to', networkAllow, terminalWidth(process.stderr))) process.stderr.write(`${line}\n`)
  }
}

const shell = process.env.SHELL || '/bin/sh'
const NO_STARTUP_FILES: Record<string, string[]> = { bash: ['--noprofile', '--norc'], zsh: ['-f'], fish: ['--no-config'] }
const flags = NO_STARTUP_FILES[basename(shell)] ?? []

const resume = Array.isArray(resumeWith) ? resumeWith.filter((word): word is string => typeof word === 'string') : []
const shellCommand = resume.length > 0 ? startWith(shell, flags, resume) : null
if (resume.length > 0 && shellCommand === null) process.stderr.write(`vajra: ${basename(shell)} cannot be told to resume ${resume[0]}; start it yourself with: ${resume.join(' ')}\n`)

const { VAJRA_TEST_COMMAND: testCommand, ...inheritedEnv } = process.env
const HOST_SESSION_POINTERS = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK']
const env = Object.fromEntries(Object.entries(inheritedEnv).filter(([name]) => !HOST_SESSION_POINTERS.includes(name)))
const direct = directCommand.length > 0
const promptCommand = ((): string | undefined => {
  if (direct || basename(shell) !== 'bash') return undefined
  const parts: string[] = []
  const existing = env.PROMPT_COMMAND
  if (existing !== undefined && existing !== '') parts.push(existing)
  else parts.push(sessionBashPromptCommand(sessionName))
  // 1049h before 1049l, or every prompt after a full-screen program is printed over earlier output (see resetTerminal in shell.ts).
  if (process.stdout.isTTY === true) parts.push(`printf '\\033[?1049h\\033[?1049l\\033[?25h\\033[?2004l\\033[?1000l\\033[?1006l\\033[m'`)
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
    for (const forwarder of forwarders) await forwarder.close()
    if (relay !== null) await relay.close()
    timingMark('inner-done')
  }
})()

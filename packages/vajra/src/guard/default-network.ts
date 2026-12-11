import { effectiveAllowList, NETWORK_PRESETS, type NetworkPolicy } from './network-policy.js'

/**
 * The network a session gets when nothing says otherwise: restricted, to the hosts that are needed to
 * work and nothing more. That is the agent's own model API (the presets in `network-policy.ts`, measured
 * in docs/agent-hosts.md) and the package registries of the ecosystems found in the project. Everything
 * else is refused by the proxy with a line naming the host, so the developer decides, once, what to add.
 *
 * A project file's own `network` key and `--network` each replace it. The user's configuration is
 * different: its `network.allow` entries *add* to this default (see `effectiveUserNetwork` below),
 * while an explicit user `network.mode: open` opens the network and explicit user `network.presets`
 * define the base the allow entries are added to. It is never an allowlist of the whole internet: a
 * preset names exact hosts.
 */
export interface DefaultNetwork {
  mode: 'restricted'
  presets: string[]
}

export function defaultNetwork(agentPresets: readonly string[], ecosystemPresets: readonly (string | undefined)[]): DefaultNetwork {
  const presets: string[] = []
  for (const name of [...agentPresets, ...ecosystemPresets]) {
    if (name === undefined || presets.includes(name)) continue
    // A name that is not a preset is a bug in a table, not something to allow silently.
    if (!Object.hasOwn(NETWORK_PRESETS, name)) throw new Error(`the default network names a preset that does not exist: ${name}`)
    presets.push(name)
  }
  return { mode: 'restricted', presets }
}

/**
 * The user configuration's network, resolved against the built-in default.
 * `allow` entries are added to the effective default list (the agent's
 * presets plus the detected ecosystems' registries, supplied lazily as
 * `builtInPresets` so a launch that never needs the default never detects
 * the project for it); an explicit `presets` list in the user configuration
 * still defines the base, to which the allow entries are added, and an
 * explicit `open` mode still opens. This is the list a project file is
 * floored against, so the floor is computed on the resulting effective
 * list rather than on the user's raw entries alone.
 */
export function effectiveUserNetwork(user: NetworkPolicy | undefined, builtInPresets: () => readonly string[]): NetworkPolicy | undefined {
  if (user === undefined) return undefined
  if (user.mode === 'open') return { mode: 'open', presets: [], allow: [], effective: [] }
  const presets = user.presets.length > 0 ? [...user.presets] : [...builtInPresets()]
  const allow = [...user.allow]
  return { mode: 'restricted', presets, allow, effective: effectiveAllowList({ presets, allow }) }
}

import { NETWORK_PRESETS } from './network-policy.js'

/**
 * The network a session gets when nothing says otherwise: restricted, to the hosts that are needed to
 * work and nothing more. That is the agent's own model API (the presets in `network-policy.ts`, measured
 * in docs/agent-hosts.md) and the package registries of the ecosystems found in the project. Everything
 * else is refused by the proxy with a line naming the host, so the developer decides, once, what to add.
 *
 * It applies only where no one wrote a `network` key: a project file, the user's configuration, or the
 * command line each replace it. It is never an allowlist of the whole internet: a preset names exact hosts.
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

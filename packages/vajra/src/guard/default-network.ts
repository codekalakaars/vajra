import { effectiveAllowList, NETWORK_PRESETS, type NetworkPolicy } from './network-policy.js'

export interface DefaultNetwork {
  mode: 'restricted'
  presets: string[]
}

export function defaultNetwork(agentPresets: readonly string[], ecosystemPresets: readonly (string | undefined)[]): DefaultNetwork {
  const presets: string[] = []
  for (const name of [...agentPresets, ...ecosystemPresets]) {
    if (name === undefined || presets.includes(name)) continue
    if (!Object.hasOwn(NETWORK_PRESETS, name)) throw new Error(`the default network names a preset that does not exist: ${name}`)
    presets.push(name)
  }
  return { mode: 'restricted', presets }
}

// The floor is computed on this resulting effective list, not on the user's raw allow entries alone.
export function effectiveUserNetwork(user: NetworkPolicy | undefined, builtInPresets: () => readonly string[]): NetworkPolicy | undefined {
  if (user === undefined) return undefined
  if (user.mode === 'open') return { mode: 'open', presets: [], allow: [], effective: [] }
  const presets = user.presets.length > 0 ? [...user.presets] : [...builtInPresets()]
  const allow = [...user.allow]
  return { mode: 'restricted', presets, allow, effective: effectiveAllowList({ presets, allow }) }
}

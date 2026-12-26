// The settings a session has that the developer can set in more than one place, and the one rule for which place wins.
// A setting is one row here and nowhere else: its name, type, built-in value, whether a change reaches a running session
// live or needs a restart, where each layer keeps it, and which values loosen confinement. The dashboard's Settings tab,
// `vajra settings`, `vajra config`, the launch and the permissions record all read this table, so a new setting is added
// by adding a row (and the code that acts on it), not by touching five parsers.

export const SETTING_NAMES = ['network', 'git', 'env', 'tracing', 'overloadGuard', 'clipboardImages'] as const
export type SettingName = (typeof SETTING_NAMES)[number]
export type SettingValue = string | boolean
export type SettingValues = Partial<Record<SettingName, SettingValue>>

// Weakest to strongest: a later layer replaces an earlier one. 'cli' is what was typed for this run; 'session' is what the
// dashboard's Settings tab set for this one session. 'policy' is not a layer anyone writes to: it names a value that came
// from a policy handed to the session (--policy, or earlier dashboard rights edits), which states what it states.
export const SETTING_LAYERS = ['builtIn', 'global', 'project', 'cli', 'session'] as const
export type SettingLayer = (typeof SETTING_LAYERS)[number]
export type SettingSource = SettingLayer | 'policy'

export class SettingsError extends Error {}

export interface SettingDef {
  name: SettingName
  label: string
  description: string
  type: 'enum' | 'boolean'
  // The values a person can pick. Booleans are written on and off in text and true and false in JSON.
  values: readonly SettingValue[]
  builtIn: SettingValue
  // 'live' means a running session can take a change with no restart *when it is able to*: the session has a handler for the
  // setting (SessionSettings.onLive) and the handler says the whole effect is now in place, otherwise the change waits for the
  // restart like any other. The rest are fixed as the shell starts (Landlock cannot change for a running process, mounts are laid
  // down once, the network mode needs a different namespace, and the recording filter is installed at launch).
  apply: 'live' | 'restart'
  // For a live setting: what is live and what is not, in a sentence the Settings tab shows.
  liveNote?: string
  // Where each layer keeps this setting, for the docs and the error messages.
  storage: { global: string; project: string; cli: string | null }
  // False for a setting whose effect has not landed in this build: it can be stored, shown and reviewed, and a session
  // records it, but nothing acts on it yet. The panel says so instead of presenting a switch that does nothing.
  wired: boolean
  placeholderNote?: string
  // The sentence a person must confirm to set a value that loosens confinement or protection, or null when the value is safe.
  loosens: (value: SettingValue) => string | null
  // The reason a value cannot be stored as a default (global or project), or null when it can. A default applies to
  // sessions nobody is watching, so the values that most widen what an agent can do are chosen per session instead.
  notDefault: (value: SettingValue) => string | null
}

const onOff = (value: SettingValue): string => (value === true ? 'on' : value === false ? 'off' : String(value))

export const SETTINGS: readonly SettingDef[] = [
  {
    name: 'network',
    label: 'Network',
    description: 'restricted reaches only the agent\u2019s model API, the registries of what the project uses and hosts you allow; open shares the host network.',
    type: 'enum',
    values: ['restricted', 'open'],
    builtIn: 'restricted',
    apply: 'restart',
    storage: { global: 'default.network.mode (or agents.<agent>.network.mode)', project: 'vajra.db project_settings', cli: '--network' },
    wired: true,
    loosens: value => (value === 'open' ? 'Switch to open networking: the network restriction is removed, the shell shares the host network again, and the allowlist is cleared.' : null),
    notDefault: () => null,
  },
  {
    name: 'git',
    label: 'Git access',
    description: 'read-only keeps .git unwritable; commit lets the agent write commits and move any branch.',
    type: 'enum',
    values: ['read-only', 'commit'],
    builtIn: 'read-only',
    apply: 'restart',
    storage: { global: 'default.git (or agents.<agent>.git)', project: 'vajra.db project_settings', cli: '--git commit' },
    wired: true,
    loosens: value => (value === 'commit' ? 'Allow Git commits: the agent can write commits and move any branch of this repository.' : null),
    notDefault: value => (value === 'commit' ? 'commit mode is chosen for one session (the Settings tab or --git commit), never stored as a default that every new session would start with' : null),
  },
  {
    name: 'env',
    label: 'Environment',
    description: 'filtered hides secret-looking variables from the shell; passthrough hands it the whole environment.',
    type: 'enum',
    values: ['filtered', 'passthrough'],
    builtIn: 'filtered',
    apply: 'restart',
    storage: { global: 'default.env.mode (or agents.<agent>.env.mode)', project: 'vajra.db project_settings', cli: null },
    wired: true,
    loosens: value => (value === 'passthrough' ? 'Pass the whole environment through: the shell sees every variable you exported, secrets included.' : null),
    notDefault: () => null,
  },
  {
    name: 'tracing',
    label: 'Recording',
    description: 'off records no commands or files; exec records which commands ran; full also records file writes and denied attempts; reads also records reads.',
    type: 'enum',
    values: ['off', 'exec', 'full', 'reads'],
    builtIn: 'exec',
    apply: 'restart',
    storage: { global: 'default.tracing (or agents.<agent>.tracing)', project: 'vajra.db project_settings', cli: '--trace, --trace-exec, --trace-reads, --no-trace' },
    wired: true,
    loosens: () => null,
    notDefault: () => null,
  },
  {
    name: 'overloadGuard',
    label: 'Overload protection',
    description: 'warns when the machine is overloaded and stops what causes it if it lasts.',
    type: 'boolean',
    values: [true, false],
    builtIn: true,
    apply: 'live',
    liveNote: 'Starts and stops now. Memory and CPU limits already given to the kernel as the session started (--max-memory, --max-cpu) stay until a restart, so a change that would leave one behind, or needs one that was never made, waits for the restart.',
    storage: { global: 'default.overload.enabled (or agents.<agent>.overload.enabled)', project: 'vajra.db project_settings', cli: '--no-overload-guard' },
    wired: true,
    loosens: value => (value === false ? 'Turn overload protection off: a runaway process in this session would no longer be stopped before it starves the machine.' : null),
    notDefault: () => null,
  },
  {
    name: 'clipboardImages',
    label: 'Clipboard images',
    description: 'lets the agent receive an image you copy, through a broker on the host, without any host clipboard access from the shell (not for a headless run, which has nobody to paste).',
    type: 'boolean',
    values: [true, false],
    // Off unless asked for: the broker can tell that the terminal had input, not that a person typed it, because a terminal's answer to a program's question is input too.
    builtIn: false,
    // The broker is made (or not) as the launch is built and its folder is mounted into the view. Off is live (the broker answers "turned off" from the next paste); on is live while this session still has its broker, and otherwise waits for the restart that builds one.
    apply: 'live',
    liveNote: 'Off applies now. On applies now while this session still has its clipboard broker; a session that started with images off needs a restart to get one.',
    storage: { global: 'default.clipboardImages (or agents.<agent>.clipboardImages)', project: 'vajra.db project_settings', cli: '--clipboard-images' },
    wired: true,
    loosens: value => (value === true ? 'Turn clipboard images on: until it is off again the agent can read any image you copy, even while you are away from the keyboard.' : null),
    notDefault: () => null,
  },
]

const BY_NAME = new Map<string, SettingDef>(SETTINGS.map(def => [def.name, def]))

export function isSettingName(name: unknown): name is SettingName {
  return typeof name === 'string' && BY_NAME.has(name)
}

export function settingDef(name: SettingName): SettingDef {
  return BY_NAME.get(name) as SettingDef
}

export function settingNames(): string {
  return SETTING_NAMES.join(', ')
}

// Text a person types ("on", "commit") or JSON a page sends (true, "commit") becomes the one stored value, or a refusal
// that says what is accepted. Nothing is guessed: a value outside the list is never rounded to the nearest one.
export function parseSettingValue(name: SettingName, raw: unknown): SettingValue {
  const def = settingDef(name)
  if (def.type === 'boolean') {
    if (raw === true || raw === 'on' || raw === 'true') return true
    if (raw === false || raw === 'off' || raw === 'false') return false
    throw new SettingsError(`${name} must be on or off`)
  }
  if (typeof raw === 'string' && (def.values as readonly string[]).includes(raw)) return raw
  throw new SettingsError(`${name} must be ${def.values.map(String).join(', ')}`)
}

export function checkSettingName(raw: unknown): SettingName {
  if (!isSettingName(raw)) throw new SettingsError(`unknown setting ${typeof raw === 'string' ? JSON.stringify(raw.slice(0, 64)) : 'name'}; the settings are ${settingNames()}`)
  return raw
}

// The text form of a value, for lines of output and for `vajra config set`, which takes strings.
export function settingText(value: SettingValue): string {
  return typeof value === 'boolean' ? onOff(value) : value
}

export function configTextOf(value: SettingValue): string {
  return typeof value === 'boolean' ? (value ? 'true' : 'false') : value
}

export interface SettingLayers {
  global?: SettingValues
  project?: SettingValues
  cli?: SettingValues
  session?: SettingValues
  // Where a global value was written (default, agents.claude), so the panel can say which one.
  globalFrom?: Partial<Record<SettingName, string>>
  // What the launch actually uses for a setting that a handed-in policy can state (network, git, env). When it differs
  // from the layers it came from that policy, and the row says so instead of naming a layer that did not decide it.
  actual?: SettingValues
  // Built-in values that depend on how the session runs (a headless run records nothing unless asked).
  builtIn?: SettingValues
}

export interface ResolvedSetting {
  name: SettingName
  value: SettingValue
  source: SettingSource
  // The value each layer holds (absent when the layer has none), so a row can show what clearing an override falls back to.
  layers: Partial<Record<SettingLayer, SettingValue>>
  globalFrom?: string
  // The value this setting returns to if the session's own override is cleared.
  fallback: SettingValue
  fallbackSource: SettingSource
}

export type ResolvedSettings = Record<SettingName, ResolvedSetting>

export function resolveSettings(input: SettingLayers): ResolvedSettings {
  const out = {} as ResolvedSettings
  for (const def of SETTINGS) {
    const layers: Partial<Record<SettingLayer, SettingValue>> = { builtIn: input.builtIn?.[def.name] ?? def.builtIn }
    for (const layer of ['global', 'project', 'cli', 'session'] as const) {
      const value = input[layer]?.[def.name]
      if (value !== undefined) layers[layer] = value
    }
    const winner = (below: boolean): { value: SettingValue; source: SettingLayer } => {
      const order = below ? SETTING_LAYERS.filter(layer => layer !== 'session') : SETTING_LAYERS
      for (let i = order.length - 1; i >= 0; i -= 1) {
        const layer = order[i] as SettingLayer
        const value = layers[layer]
        if (value !== undefined) return { value, source: layer }
      }
      return { value: def.builtIn, source: 'builtIn' }
    }
    const full = winner(false)
    const lower = winner(true)
    // A handed-in policy decided this one when the launch used a value the layers do not hold. The session's own
    // override is applied above the policy, so while one exists the layers alone are the answer.
    const hasSession = layers.session !== undefined
    const actual = input.actual?.[def.name]
    const fromPolicy = !hasSession && actual !== undefined && actual !== full.value
    out[def.name] = {
      name: def.name,
      value: fromPolicy ? actual : full.value,
      source: fromPolicy ? 'policy' : full.source,
      layers,
      ...(input.globalFrom?.[def.name] !== undefined ? { globalFrom: input.globalFrom[def.name] as string } : {}),
      fallback: fromPolicy ? actual : lower.value,
      fallbackSource: fromPolicy ? 'policy' : lower.source,
    }
  }
  return out
}

export const SOURCE_TEXT: Record<SettingSource, string> = {
  builtIn: 'built-in',
  global: 'global default',
  project: 'project default',
  cli: 'typed for this run',
  session: 'this session',
  policy: 'the session policy',
}

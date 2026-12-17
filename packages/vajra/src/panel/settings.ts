import { SETTINGS, SOURCE_TEXT, type ResolvedSettings, type SettingName, type SettingSource, type SettingValue } from '../settings/registry.js'

// The Settings tab's answer for one session: every registered setting with its value, which layer decided it, what the
// running shell has now, and what clearing the session's own choice would fall back to. Built from two resolutions (the
// one the next start would use, and the one the running shell started with), so a row can say "applies on restart".

export interface SettingChoice {
  value: SettingValue
  // The sentence to confirm before choosing this value for the session, or null.
  confirm: string | null
  // Why this value cannot be a stored default, or null.
  notDefault: string | null
}

export interface SettingRow {
  name: SettingName
  label: string
  description: string
  type: 'enum' | 'boolean'
  choices: SettingChoice[]
  value: SettingValue
  source: SettingSource
  sourceText: string
  // Where a global default was written (default, agents.claude), when that is what decided the value.
  from: string | null
  // What each layer holds, so the row can show the chain.
  layers: Partial<Record<'builtIn' | 'global' | 'project' | 'cli' | 'session', SettingValue>>
  // Set when this session has its own value (it can be cleared).
  overridden: boolean
  fallback: SettingValue
  fallbackSource: SettingSource
  fallbackSourceText: string
  // The value the running shell started with, and whether the change is waiting for a restart.
  applied: SettingValue
  pendingRestart: boolean
  apply: 'live' | 'restart'
  liveNote: string | null
  wired: boolean
  note: string | null
}

export interface SettingsView {
  settings: SettingRow[]
  pendingRestart: boolean
}

export function settingsView(next: ResolvedSettings, applied: ResolvedSettings | null, overridden: (name: SettingName) => boolean): SettingsView {
  const settings: SettingRow[] = SETTINGS.map(def => {
    const now = next[def.name]
    const running = applied?.[def.name].value ?? now.value
    return {
      name: def.name,
      label: def.label,
      description: def.description,
      type: def.type,
      choices: def.values.map(value => ({ value, confirm: def.loosens(value), notDefault: def.notDefault(value) })),
      value: now.value,
      source: now.source,
      sourceText: SOURCE_TEXT[now.source],
      from: now.source === 'global' && now.globalFrom !== undefined ? now.globalFrom : null,
      layers: now.layers,
      overridden: overridden(def.name),
      fallback: now.fallback,
      fallbackSource: now.fallbackSource,
      fallbackSourceText: SOURCE_TEXT[now.fallbackSource],
      applied: running,
      // A setting nothing acts on yet is stored and recorded but never asks for a restart.
      pendingRestart: def.wired && running !== now.value,
      apply: def.apply,
      liveNote: def.liveNote ?? null,
      wired: def.wired,
      note: def.placeholderNote ?? null,
    }
  })
  return { settings, pendingRestart: settings.some(row => row.pendingRestart) }
}

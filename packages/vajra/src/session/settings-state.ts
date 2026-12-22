import { checkSettingName, parseSettingValue, settingDef, type SettingName, type SettingValue, type SettingValues } from '../settings/registry.js'

// The settings the Settings tab has set for one running session. They live in this process's memory, like the session's
// pending policy: the confined shell cannot reach them, a restart keeps them (the shell loop holds this object across
// restarts), and the session ending forgets them. What was in force is kept by the permissions revisions, not here.
export interface SessionSettings {
  values: () => SettingValues
  has: (name: SettingName) => boolean
  set: (name: SettingName, value: SettingValue) => void
  clear: (name: SettingName) => void
  // A setting that can change with no restart registers how here, and only then is a change to it applied live: the
  // handler returns true when it took the value, false when it cannot (the change then waits for the restart). Nothing is
  // registered today; the clipboard broker adds its own when it lands.
  onLive: (name: SettingName, handler: (value: SettingValue) => boolean) => void
  tryLive: (name: SettingName, value: SettingValue) => boolean
}

export function createSessionSettings(): SessionSettings {
  const held: SettingValues = {}
  const handlers = new Map<SettingName, (value: SettingValue) => boolean>()
  return {
    values: () => ({ ...held }),
    has: name => held[name] !== undefined,
    // Checked again here, so no caller can store a value the registry would refuse.
    set: (name, value) => { held[checkSettingName(name)] = parseSettingValue(name, value) },
    clear: name => { delete held[checkSettingName(name)] },
    onLive: (name, handler) => {
      if (settingDef(name).apply !== 'live') throw new Error(`${name} is not a live setting`)
      handlers.set(name, handler)
    },
    tryLive: (name, value) => {
      const handler = handlers.get(name)
      if (handler === undefined) return false
      try { return handler(value) === true } catch { return false }
    },
  }
}

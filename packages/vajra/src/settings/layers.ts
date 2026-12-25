import type { EffectiveUserSettings } from '../guard/user-config.js'
import type { SettingName, SettingValue, SettingValues } from './registry.js'

// What the user configuration (the global layer) holds for each setting, with where it was written, read from the one
// merge that already combines `default` with the agent's own section.
export function globalSettingValues(user: EffectiveUserSettings | null): { values: SettingValues; from: Partial<Record<SettingName, string>> } {
  const values: SettingValues = {}
  const from: Partial<Record<SettingName, string>> = {}
  if (user === null) return { values, from }
  const put = (name: SettingName, value: SettingValue | undefined, source: string | undefined): void => {
    if (value === undefined) return
    values[name] = value
    if (source !== undefined) from[name] = source
  }
  if (user.networkModeSource !== undefined) put('network', user.network?.mode, user.networkModeSource)
  put('git', user.git, user.gitSource)
  if (user.envModeSource !== undefined) put('env', user.env?.mode, user.envModeSource)
  put('tracing', user.tracing, user.tracingSource)
  put('overloadGuard', user.overload?.enabled, user.overloadSources?.enabled)
  put('clipboardImages', user.clipboardImages, user.clipboardImagesSource)
  return { values, from }
}

// What was typed on the command line for this run. The network and Git flags are policy words (--network, --git), so
// they arrive as the launch options they already were; the recording and overload flags are read here. A new flag for a
// registered setting is added here and nowhere else.
export function cliSettingValues(options: {
  networkMode?: 'open' | 'restricted'
  gitCommit?: boolean
  trace?: boolean
  traceExecOnly?: boolean
  traceReads?: boolean
  overloadEnabled?: boolean
  clipboardImages?: boolean
}): SettingValues {
  const values: SettingValues = {}
  if (options.networkMode !== undefined) values.network = options.networkMode
  if (options.gitCommit === true) values.git = 'commit'
  // The same order the flags have always had: reads implies full recording, full beats exec-only, --no-trace is off.
  if (options.traceReads === true) values.tracing = 'reads'
  else if (options.trace === true) values.tracing = 'full'
  else if (options.traceExecOnly === true) values.tracing = 'exec'
  else if (options.trace === false) values.tracing = 'off'
  if (options.overloadEnabled === false) values.overloadGuard = false
  if (options.clipboardImages !== undefined) values.clipboardImages = options.clipboardImages
  return values
}

import { Command } from 'commander'
import { activityRoot } from '../activity/log.js'
import { loadUserConfig, effectiveUserSettings, normalizeUserAgent, userConfigPath } from '../guard/user-config.js'
import { setGlobalDefault } from '../guard/user-config-write.js'
import { PolicyFileError } from '../guard/policy-error.js'
import { projectDefaultHistory, readProjectDefaults, writeProjectDefault } from '../session/settings-db.js'
import { cliSettingValues, globalSettingValues } from '../settings/layers.js'
import { checkSettingName, parseSettingValue, resolveSettings, settingDef, SETTINGS, settingNames, settingText, SettingsError, SOURCE_TEXT } from '../settings/registry.js'
import { briefSafe, displaySafe } from './display.js'
import { printWrapped } from './format.js'
import { resolveProject } from './project-root.js'
import { usageError } from './session-program.js'

// The defaults a new session starts with, in the two places they are kept: for one project (the state directory, never the
// checkout) and for every project (the user configuration, the same file `vajra config` edits). A running session's own
// choices are made in the dashboard's Settings tab. Each write is checked by the registry that the dashboard and the launch use.

const SETTINGS_USAGE = 'Usage: vajra settings <list|set|clear|history> [options]'

function refuse(message: string): void {
  printWrapped(`vajra: ${briefSafe(message)}`, process.stderr, { indent: ' '.repeat(7) })
  process.exitCode = 125
}

function strictLeaf(command: Command): Command {
  return command.exitOverride().configureOutput({ writeErr: () => {} }).allowExcessArguments(false)
}

function projectOf(options: { project?: string }): string {
  return resolveProject({ ...(options.project !== undefined ? { project: options.project } : {}) }).projectRoot
}

// The registry's own refusal text for a bad name, value or default, or the file's, printed as one line.
function fail(error: unknown): void {
  if (error instanceof SettingsError || error instanceof PolicyFileError) refuse(error.message)
  else refuse(`could not change the defaults (${error instanceof Error ? error.message : String(error)}); check the state and configuration directories and run again`)
}

interface ListOptions { project?: string; agent?: string; json?: boolean }

function listCommand(options: ListOptions): void {
  let agent: 'claude' | 'opencode' | 'codex' | null = null
  if (options.agent !== undefined) {
    const named = normalizeUserAgent(options.agent)
    if (named === null || named === 'default') { refuse(`--agent ${displaySafe(options.agent)}: expected claude, opencode or codex`); return }
    agent = named
  }
  let project: string
  try { project = projectOf(options) } catch (error) { refuse(error instanceof Error ? error.message : String(error)); return }
  try {
    const config = loadUserConfig(userConfigPath(process.env), process.env)
    const global = globalSettingValues(config === null ? null : effectiveUserSettings(config, agent))
    const stored = readProjectDefaults(activityRoot(), project)
    const resolved = resolveSettings({ global: global.values, globalFrom: global.from, project: stored.values, cli: cliSettingValues({}) })
    if (options.json === true) {
      process.stdout.write(`${JSON.stringify({ project, agent, settings: SETTINGS.map(def => ({ name: def.name, value: resolved[def.name].value, source: resolved[def.name].source, layers: resolved[def.name].layers, apply: def.apply, wired: def.wired })), ignored: stored.ignored }, null, 2)}\n`)
      return
    }
    printWrapped(`defaults for new sessions in ${displaySafe(project)}${agent === null ? '' : ` (agent ${agent})`}: built-in, then the global default, then the project default; a flag typed for a run and a choice in the dashboard's Settings tab come after`, process.stdout)
    for (const def of SETTINGS) {
      const row = resolved[def.name]
      const from = row.source === 'global' && row.globalFrom !== undefined ? ` (${row.globalFrom})` : ''
      printWrapped(`${def.name}: ${settingText(row.value)}  [${SOURCE_TEXT[row.source]}${from}; ${def.apply === 'live' ? 'applies now when the session can, else on restart' : 'applies on restart'}${def.wired ? '' : '; nothing acts on it yet'}]`, process.stdout, { indent: ' '.repeat(2) })
    }
    for (const note of stored.ignored) printWrapped(`warning: a stored project default is ignored: ${displaySafe(note)}`, process.stderr)
  } catch (error) {
    fail(error)
  }
}

export function settingsCommand(): Command {
  const settings = new Command('settings')
    .description('See and change the defaults new sessions start with: for one project, or for every project')
    .enablePositionalOptions()
    .action((_options: unknown, command: Command) => {
      if (command.args.length > 0) usageError(`unknown command '${command.args[0]}'`, SETTINGS_USAGE)
      else listCommand({})
    })

  settings.addCommand(strictLeaf(new Command('list')
    .description('Show each setting, its value for new sessions and where that value comes from')
    .option('--project <dir>', 'the project to show (default: the current directory)')
    .option('--agent <name>', 'show the global default for this agent: claude, opencode or codex')
    .option('--json', 'machine-readable output')
    .action((options: ListOptions) => listCommand(options))))

  settings.addCommand(strictLeaf(new Command('set')
    .description(`Set a default for new sessions in a project (the default) or in every project (--global). Settings: ${settingNames()}`)
    .argument('<setting>', 'the name of the setting')
    .argument('<value>', 'its value: one of the values `vajra settings list` shows (on and off for the switches)')
    .option('--project <dir>', 'the project (default: the current directory)')
    .option('--global', 'set it for every project, in the user configuration')
    .action((rawName: string, rawValue: string, options: { project?: string; global?: boolean }) => {
      try {
        const name = checkSettingName(rawName)
        const value = parseSettingValue(name, rawValue)
        if (options.global === true && options.project !== undefined) { refuse('--global and --project cannot be used together: a default is for one project or for all of them'); return }
        const where = options.global === true ? 'every project' : projectOf(options)
        const note = settingDef(name).loosens(value)
        if (options.global === true) setGlobalDefault(name, value)
        else writeProjectDefault(activityRoot(), projectOf(options), name, value)
        printWrapped(`vajra: new sessions in ${displaySafe(where)} start with ${name} ${settingText(value)}; running sessions keep what they have until they restart`, process.stdout, { indent: ' '.repeat(7) })
        if (note !== null) printWrapped(`vajra: warning: ${note}`, process.stderr, { indent: ' '.repeat(7) })
      } catch (error) {
        fail(error)
      }
    })))

  settings.addCommand(strictLeaf(new Command('clear')
    .description('Remove a default, so new sessions fall back to the layer below it')
    .argument('<setting>', 'the name of the setting')
    .option('--project <dir>', 'the project (default: the current directory)')
    .option('--global', 'clear the global default')
    .action((rawName: string, options: { project?: string; global?: boolean }) => {
      try {
        const name = checkSettingName(rawName)
        if (options.global === true && options.project !== undefined) { refuse('--global and --project cannot be used together: a default is for one project or for all of them'); return }
        if (options.global === true) setGlobalDefault(name, null)
        else writeProjectDefault(activityRoot(), projectOf(options), name, null)
        printWrapped(`vajra: cleared the ${options.global === true ? 'global' : 'project'} default for ${name}`, process.stdout, { indent: ' '.repeat(7) })
      } catch (error) {
        fail(error)
      }
    })))

  settings.addCommand(strictLeaf(new Command('history')
    .description('Show every change to the stored defaults of a project, oldest first')
    .option('--project <dir>', 'the project (default: the current directory)')
    .action((options: { project?: string }) => {
      try {
        const rows = projectDefaultHistory(activityRoot(), projectOf(options))
        if (rows.length === 0) { printWrapped('no stored defaults for this project', process.stdout); return }
        for (const row of rows) printWrapped(`${new Date(row.recordedAt).toISOString()}  ${displaySafe(row.name)} ${row.value === null ? 'cleared' : displaySafe(String(row.value))}`, process.stdout)
      } catch (error) {
        fail(error)
      }
    })))

  return settings
}

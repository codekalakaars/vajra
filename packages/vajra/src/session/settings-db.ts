import { dbPresent, withDb } from './permissions-db.js'
import { HELPER_MAINS, parseHelperPolicy, type HelperMain, type HelperPolicy } from '../delegate/stored.js'
import { checkSettingName, isSettingName, parseSettingValue, settingDef, SettingsError, type SettingName, type SettingValue, type SettingValues } from '../settings/registry.js'

// Defaults stored for one project, in vajra.db beside the permission records. Not in the checkout: a repository cannot
// carry settings that start your sessions looser than you chose, and the state directory is not in the confined view,
// so the shell can neither read nor change them. Rows are only added, like the permission revisions: a change is a new
// row and a cleared default is a row with no value, so what applied to an earlier session can still be worked out.
// The project is the resolved project root the session ran in, so two checkouts of one repository have their own.

export interface ProjectSettingChange {
  seq: number
  name: string
  value: SettingValue | null
  recordedAt: number
}

export interface ProjectDefaults {
  values: SettingValues
  // Stored rows that cannot be used (an unknown name or a value the registry no longer accepts, as a newer or hand-edited
  // database could hold), reported so a launch can say it ignored them and not apply them silently.
  ignored: string[]
}

// Rows of the same table that are not settings: which helpers one main agent may use in this project.
const helperRow = (main: HelperMain): string => `helpers.${main}`
const HELPER_ROWS = new Set(HELPER_MAINS.map(helperRow))

function decode(name: string, text: string | null): { value: SettingValue } | { ignored: string } | null {
  if (text === null) return null
  if (!isSettingName(name)) return { ignored: `${name.slice(0, 64)}: not a setting this version knows` }
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return { ignored: `${name}: the stored value is not readable` } }
  try {
    const value = parseSettingValue(name, raw)
    const why = settingDef(name).notDefault(value)
    // A value that cannot be set as a default is not applied from a database row either, however it got there.
    return why === null ? { value } : { ignored: `${name}: ${why}` }
  } catch (error) {
    return { ignored: `${name}: ${error instanceof SettingsError ? error.message : 'the stored value is not valid'}` }
  }
}

export function readProjectDefaults(activityDir: string, project: string): ProjectDefaults {
  if (!dbPresent(activityDir)) return { values: {}, ignored: [] }
  return withDb(activityDir, db => {
    const values: SettingValues = {}
    const ignored: string[] = []
    const rows = db.prepare(`SELECT name, value FROM project_settings
      WHERE seq IN (SELECT MAX(seq) FROM project_settings WHERE project = ? GROUP BY name) ORDER BY name`).all(project)
    for (const row of rows) {
      const name = String(row.name)
      if (HELPER_ROWS.has(name)) continue
      const decoded = decode(name, row.value === null ? null : String(row.value))
      if (decoded === null) continue
      if ('ignored' in decoded) ignored.push(decoded.ignored)
      else values[name as SettingName] = decoded.value
    }
    return { values, ignored }
  })
}

// Validated here, in the one place every writer (the command line and the dashboard) goes through, so neither can store
// a value the launch would then ignore. A null value clears the default.
export function writeProjectDefault(activityDir: string, project: string, rawName: unknown, rawValue: unknown, now = Date.now()): void {
  const name = checkSettingName(rawName)
  if (typeof project !== 'string' || project === '' || project.length > 4096) throw new SettingsError('the project must be a folder path')
  let encoded: string | null = null
  if (rawValue !== null) {
    const value = parseSettingValue(name, rawValue)
    const why = settingDef(name).notDefault(value)
    if (why !== null) throw new SettingsError(`${name}: ${why}`)
    encoded = JSON.stringify(value)
  }
  withDb(activityDir, db => {
    // Clearing a default that is not set adds nothing, so the history is not padded with rows that changed no state.
    if (encoded === null) {
      const latest = db.prepare('SELECT value FROM project_settings WHERE project = ? AND name = ? ORDER BY seq DESC LIMIT 1').get(project, name)
      if (latest === undefined || latest.value === null) return
    }
    db.prepare('INSERT INTO project_settings (project, name, value, recorded_at) VALUES (?, ?, ?, ?)').run(project, name, encoded, now)
  })
}

export function projectDefaultHistory(activityDir: string, project: string): ProjectSettingChange[] {
  if (!dbPresent(activityDir)) return []
  return withDb(activityDir, db => db.prepare('SELECT seq, name, value, recorded_at FROM project_settings WHERE project = ? ORDER BY seq')
    .all(project)
    .filter(row => !HELPER_ROWS.has(String(row.name)))
    .map(row => {
      let value: SettingValue | null = null
      try { if (row.value !== null) value = JSON.parse(String(row.value)) as SettingValue } catch {}
      return { seq: Number(row.seq), name: String(row.name), value, recordedAt: Number(row.recorded_at) }
    }))
}

// This project's own choice of helpers, or null when it has none and the general one applies. A stored value that cannot be read throws: falling back to the general choice could allow what this project was told not to.
export function readProjectHelpers(activityDir: string, project: string, main: HelperMain): HelperPolicy | null {
  if (!dbPresent(activityDir)) return null
  const row = withDb(activityDir, db => db.prepare('SELECT value FROM project_settings WHERE project = ? AND name = ? ORDER BY seq DESC LIMIT 1').get(project, helperRow(main)))
  if (row === undefined || row.value === null) return null
  return parseHelperPolicy(JSON.parse(String(row.value)), main)
}

export function writeProjectHelpers(activityDir: string, project: string, main: HelperMain, value: Record<string, unknown> | null, now = Date.now()): void {
  if (project === '' || project.length > 4096) throw new SettingsError('the project must be a folder path')
  const encoded = value === null ? null : JSON.stringify(parseHelperPolicy(value, main).kept)
  withDb(activityDir, db => {
    db.prepare('INSERT INTO project_settings (project, name, value, recorded_at) VALUES (?, ?, ?, ?)').run(project, helperRow(main), encoded, now)
  })
}

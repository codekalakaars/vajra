// The desktop menu entry for an AppImage, which installs nothing by itself.
// Only entries Vajra wrote are replaced or removed.

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, isAbsolute, join } from 'node:path'

export interface MenuPlace {
  entry: string
  icon: string
}

const MARKER = 'X-Vajra-AppImage=true'
const BAD_PATH = 'That path cannot be put in a menu entry.'

export function menuPlace(env: NodeJS.ProcessEnv, home: string): MenuPlace {
  const xdg = env.XDG_DATA_HOME
  const base = xdg !== undefined && isAbsolute(xdg) ? xdg : join(home, '.local', 'share')
  return {
    entry: join(base, 'applications', 'vajra-desktop.desktop'),
    icon: join(base, 'icons', 'hicolor', '512x512', 'apps', 'vajra-desktop.png'),
  }
}

/** A percent sign is written twice in an entry, and GNOME then does not find the program, so there is no right way to write one. */
function checkPath(file: string): void {
  if (!isAbsolute(file) || /[\u0000-\u001f\u007f%]/.test(file)) throw new Error(BAD_PATH)
}

/** The general string escaping of the Desktop Entry spec, for the characters a path can hold. */
function escapeValue(value: string): string {
  return value.replace(/\\/g, '\\\\')
}

function quoteExec(file: string): string {
  let quoted = ''
  for (const ch of file) {
    if (ch === '"' || ch === '`' || ch === '$' || ch === '\\') quoted += `\\${ch}`
    else quoted += ch
  }
  return `"${escapeValue(quoted)}"`
}

export function entryText(file: string): string {
  checkPath(file)
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Vajra',
    'Comment=Confined AI agent terminals and the Vajra dashboard',
    `Exec=${quoteExec(file)}`,
    `TryExec=${escapeValue(file)}`,
    'Icon=vajra-desktop',
    'Terminal=false',
    'Categories=Development;',
    'StartupWMClass=vajra-desktop',
    MARKER,
    '',
  ].join('\n')
}

function hasMarker(text: string): boolean {
  return text.split(/\r?\n/).includes(MARKER)
}

export function menuState(place: MenuPlace, file: string): 'none' | 'ours' | 'moved' | 'other' {
  let text: string
  try {
    text = readFileSync(place.entry, 'utf-8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'other'
  }
  if (!hasMarker(text)) return 'other'
  try { return text === entryText(file) ? 'ours' : 'moved' } catch { return 'moved' }
}

function writeOver(target: string, data: string | Buffer): void {
  const temp = `${target}.tmp-${randomBytes(6).toString('hex')}`
  try {
    writeFileSync(temp, data, { flag: 'wx', mode: 0o644 })
    renameSync(temp, target)
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {}
    throw error
  }
}

export function addMenuEntry(place: MenuPlace, file: string, iconFrom: string): void {
  if (menuState(place, file) === 'other') throw new Error('Another program already has a menu entry for Vajra.')
  const text = entryText(file)
  const icon = readFileSync(iconFrom)
  mkdirSync(dirname(place.icon), { recursive: true })
  mkdirSync(dirname(place.entry), { recursive: true })
  writeOver(place.icon, icon)
  writeOver(place.entry, text)
}

export function removeMenuEntry(place: MenuPlace): void {
  let text: string
  try {
    text = readFileSync(place.entry, 'utf-8')
  } catch {
    return
  }
  if (!hasMarker(text)) return
  for (const target of [place.entry, place.icon]) {
    try {
      unlinkSync(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

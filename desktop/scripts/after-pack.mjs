// electron-builder keeps the file modes it finds, and a checkout on a drive without Unix modes (or a
// loose umask) has everything writable by everyone. So they are set here, before the AppImage is made.
import { chmodSync, copyFileSync, lstatSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROGRAMS = new Set(['AppRun', 'vajra-desktop', 'chrome-sandbox', 'chrome_crashpad_handler'])

export function setModes(top, programs, folder = top) {
  chmodSync(folder, 0o755)
  for (const name of readdirSync(folder)) {
    const path = join(folder, name)
    const kind = lstatSync(path)
    if (kind.isSymbolicLink()) continue
    if (kind.isDirectory()) setModes(top, programs, path)
    else chmodSync(path, programs.has(relative(top, path)) ? 0o755 : 0o644)
  }
}

export default async function afterPack({ appOutDir, targets }) {
  // The app's folder is copied over electron-builder's own launcher, so this one takes its place.
  if (targets.some(one => one.name === 'appImage')) copyFileSync(fileURLToPath(new URL('../assets/AppRun', import.meta.url)), join(appOutDir, 'AppRun'))
  setModes(appOutDir, PROGRAMS)
}

// What the compiler does not carry over: the pages, the two bridges and the terminal library.
import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const from = (...parts) => join(root, ...parts)

for (const folder of ['preload', 'views']) {
  rmSync(from('dist', folder), { recursive: true, force: true })
  cpSync(from('src', folder), from('dist', folder), { recursive: true })
}
cpSync(from('update.json'), from('dist', 'update.json'))
cpSync(from('assets', 'icon.png'), from('dist', 'icon.png'))
mkdirSync(from('dist', 'views', 'vendor'), { recursive: true })
for (const file of ['@xterm/xterm/lib/xterm.js', '@xterm/xterm/css/xterm.css', '@xterm/addon-fit/lib/addon-fit.js']) {
  cpSync(from('node_modules', file), from('dist', 'views', 'vendor', file.split('/').pop()))
}

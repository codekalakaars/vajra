// Builds the .deb. electron-builder keeps the file modes it finds, and a checkout on a drive without
// Unix modes (or a loose umask) has everything writable by everyone, which installed under /opt would
// let any program on the machine change the app. So the modes are set here and then checked.
import { execFileSync } from 'node:child_process'
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'))
const deb = join(root, 'dist-packages', `vajra-desktop_${version}_amd64.deb`)
const PROGRAMS = new Set(['opt/Vajra/vajra-desktop', 'opt/Vajra/chrome-sandbox', 'opt/Vajra/chrome_crashpad_handler', 'DEBIAN/postinst', 'DEBIAN/postrm'])

/** What is wrong with a package's file list (`dpkg-deb -c`), or an empty list. */
export function modeProblems(listing) {
  return listing.split('\n').filter(line => line !== '').flatMap(line => {
    const [mode, owner] = line.split(/\s+/)
    const problems = []
    if (owner !== 'root/root' && owner !== '0/0') problems.push(`not owned by root: ${line}`)
    if (!mode.startsWith('l') && (mode[5] === 'w' || mode[8] === 'w')) problems.push(`writable by others: ${line}`)
    if (/[st]/i.test(mode.slice(1))) problems.push(`special mode: ${line}`)
    return problems
  })
}

function setModes(top, folder = top) {
  chmodSync(folder, 0o755)
  for (const name of readdirSync(folder)) {
    const path = join(folder, name)
    const kind = lstatSync(path)
    if (kind.isSymbolicLink()) continue
    if (kind.isDirectory()) setModes(top, path)
    else chmodSync(path, PROGRAMS.has(relative(top, path)) ? 0o755 : 0o644)
  }
}

function main() {
  const run = (file, args, options = {}) => execFileSync(file, args, { cwd: root, stdio: 'inherit', ...options })
  rmSync(join(root, 'dist-packages'), { recursive: true, force: true })
  run(join(root, 'node_modules', '.bin', 'electron-builder'), ['--linux', 'deb', '--x64', '--publish', 'never'])
  const work = mkdtempSync(join(tmpdir(), 'vajra-deb-'))
  try {
    const tree = join(work, 'tree')
    run('dpkg-deb', ['-R', deb, tree])
    setModes(tree)
    run('dpkg-deb', ['--root-owner-group', '-Zxz', '-b', tree, deb])
    const problems = modeProblems(execFileSync('dpkg-deb', ['-c', deb], { encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024 }))
    if (problems.length > 0) {
      rmSync(deb)
      throw new Error(`the package was removed, its files are not safe to install:\n${problems.slice(0, 10).join('\n')}`)
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  process.stdout.write(`${deb}\n`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()

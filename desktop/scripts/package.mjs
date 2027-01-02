// Builds the AppImage, or with "deb" the Debian package. Both are made in a folder on a drive with Unix
// modes, and their files checked: installed with a file others could change, any program on the machine
// could change the app.
import { execFileSync } from 'node:child_process'
import { copyFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setModes } from './after-pack.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'))
const PROGRAMS = new Set(['opt/Vajra/vajra-desktop', 'opt/Vajra/chrome-sandbox', 'opt/Vajra/chrome_crashpad_handler', 'DEBIAN/postinst', 'DEBIAN/postrm'])
const run = (file, args, options = {}) => execFileSync(file, args, { cwd: root, stdio: 'inherit', ...options })
const read = (file, args) => execFileSync(file, args, { encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024 })

/** What is wrong with a package's file list (`dpkg-deb -c` or `unsquashfs -lln`), or an empty list. */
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

function checked(listing) {
  const problems = modeProblems(listing)
  if (listing.trim() === '' || problems.length > 0) throw new Error(`the package is not kept, its files are not safe to install:\n${problems.slice(0, 10).join('\n')}`)
}

function build(target, work) {
  // Copied into the package as it is, mode included.
  const icon = join(work, 'icon.png')
  copyFileSync(join(root, 'assets', 'icon.png'), icon)
  chmodSync(icon, 0o644)
  run(join(root, 'node_modules', '.bin', 'electron-builder'), ['--linux', target, '--x64', '--publish', 'never', `-c.directories.output=${work}`, `-c.linux.icon=${icon}`])
}

function appImage(work) {
  const made = join(work, `Vajra-Desktop-${version}-x86_64.AppImage`)
  build('AppImage', work)
  const offset = read(made, ['--appimage-offset']).trim()
  checked(read('unsquashfs', ['-lln', '-o', offset, made]).split('\n').filter(line => /^[-dlbcps][-rwxstST]{9} /.test(line)).join('\n'))
  if (read('unsquashfs', ['-cat', '-o', offset, made, 'AppRun']) !== readFileSync(join(root, 'assets', 'AppRun'), 'utf-8')) throw new Error('the AppImage does not have the launcher of this checkout')
  return made
}

function deb(work) {
  const made = join(work, `vajra-desktop_${version}_amd64.deb`)
  build('deb', work)
  const tree = join(work, 'tree')
  run('dpkg-deb', ['-R', made, tree])
  setModes(tree, PROGRAMS)
  run('dpkg-deb', ['--root-owner-group', '-Zxz', '-b', tree, made])
  checked(read('dpkg-deb', ['-c', made]))
  return made
}

function main() {
  // For the folders electron-builder makes itself.
  process.umask(0o022)
  const work = mkdtempSync(join(tmpdir(), 'vajra-package-'))
  try {
    const made = process.argv[2] === 'deb' ? deb(work) : appImage(work)
    const folder = join(root, 'dist-packages')
    mkdirSync(folder, { recursive: true })
    const kept = join(folder, made.split('/').pop())
    rmSync(kept, { force: true })
    copyFileSync(made, kept)
    chmodSync(kept, 0o755)
    process.stdout.write(`${kept}\n`)
    if ((statSync(kept).mode & 0o022) !== 0) process.stdout.write('Others on this machine could change that copy, because its drive keeps no Unix permissions. To use it here, copy it to your home folder first.\n')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()

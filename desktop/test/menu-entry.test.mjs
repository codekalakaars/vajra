import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { addMenuEntry, entryText, menuPlace, menuState, removeMenuEntry } from '../dist/main/menu-entry.js'

const root = mkdtempSync(join(tmpdir(), 'vajra-menu-'))
after(() => rmSync(root, { recursive: true, force: true }))

const fresh = () => mkdtempSync(join(root, 'p-'))
const iconSource = name => {
  const file = join(root, `${name}.png`)
  writeFileSync(file, 'png-content')
  return file
}

test('the menu place follows XDG_DATA_HOME when it is absolute, else the home folder', () => {
  const env = menuPlace({ XDG_DATA_HOME: '/data/x' }, '/home/u')
  assert.deepEqual(env, {
    entry: '/data/x/applications/vajra-desktop.desktop',
    icon: '/data/x/icons/hicolor/512x512/apps/vajra-desktop.png',
  })
  for (const set of [{}, { XDG_DATA_HOME: 'data' }]) {
    const place = menuPlace(set, '/home/u')
    assert.deepEqual(place, {
      entry: '/home/u/.local/share/applications/vajra-desktop.desktop',
      icon: '/home/u/.local/share/icons/hicolor/512x512/apps/vajra-desktop.png',
    })
  }
})

test('the entry has the keys in order and quotes the path as the spec says', () => {
  const file = '/tmp/a b"c$d`e\\fg'
  assert.equal(entryText(file), [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Vajra',
    'Comment=Confined AI agent terminals and the Vajra dashboard',
    'Exec="/tmp/a b\\\\"c\\\\$d\\\\`e\\\\\\\\fg"',
    'TryExec=/tmp/a b"c$d`e\\\\fg',
    'Icon=vajra-desktop',
    'Terminal=false',
    'Categories=Development;',
    'StartupWMClass=vajra-desktop',
    'X-Vajra-AppImage=true',
    '',
  ].join('\n'))
})

test('a relative path and a path with a control character or a percent sign, which desktops read differently, are refused', () => {
  for (const file of ['vajra.AppImage', '/tmp/a\u0007b', '/tmp/a\nb', '/tmp/a\u007fb', '/tmp/a%fb', '/tmp/a % b']) {
    assert.throws(() => entryText(file), { message: 'That path cannot be put in a menu entry.' }, JSON.stringify(file))
  }
})

test('the state is none, ours, moved or other', () => {
  const place = menuPlace({}, fresh())
  const file = '/opt/Vajra.AppImage'
  assert.equal(menuState(place, file), 'none')
  addMenuEntry(place, file, iconSource('state'))
  assert.equal(menuState(place, file), 'ours')
  assert.equal(menuState(place, '/opt/Other.AppImage'), 'moved')
  writeFileSync(place.entry, entryText('/opt/Other.AppImage'))
  assert.equal(menuState(place, file), 'moved')
  writeFileSync(place.entry, '[Desktop Entry]\nName=Another Vajra\n')
  assert.equal(menuState(place, file), 'other')
  writeFileSync(place.entry, `[Desktop Entry]\nName=Vajra\nX-Vajra-AppImage=true\n`)
  assert.equal(menuState(place, file), 'moved')
  rmSync(place.entry)
  mkdirSync(place.entry)
  assert.equal(menuState(place, file), 'other')
})

test('adding writes the icon and the entry, and another program\'s entry is left alone', () => {
  const place = menuPlace({}, fresh())
  const file = '/opt/Vajra.AppImage'
  addMenuEntry(place, file, iconSource('add'))
  assert.equal(readFileSync(place.entry, 'utf-8'), entryText(file))
  assert.equal(readFileSync(place.icon, 'utf-8'), 'png-content')
  assert.equal(lstatSync(place.entry).mode & 0o777, 0o644)
  assert.equal(lstatSync(place.icon).mode & 0o777, 0o644)
  writeFileSync(place.entry, '[Desktop Entry]\nType=Application\nName=Vajra\n')
  writeFileSync(place.icon, 'other-icon')
  assert.throws(() => addMenuEntry(place, '/opt/New.AppImage', iconSource('other')), { message: 'Another program already has a menu entry for Vajra.' })
  assert.equal(readFileSync(place.entry, 'utf-8'), '[Desktop Entry]\nType=Application\nName=Vajra\n')
  assert.equal(readFileSync(place.icon, 'utf-8'), 'other-icon')
})

test('a link in place of the entries is replaced and its target is untouched', () => {
  const place = menuPlace({}, fresh())
  mkdirSync(dirname(place.entry), { recursive: true })
  mkdirSync(dirname(place.icon), { recursive: true })
  const target = join(root, 'linked.desktop')
  writeFileSync(target, entryText('/opt/Old.AppImage'))
  symlinkSync(target, place.entry)
  const iconTarget = join(root, 'linked.png')
  writeFileSync(iconTarget, 'old-icon')
  symlinkSync(iconTarget, place.icon)
  const file = '/opt/Vajra.AppImage'
  addMenuEntry(place, file, iconSource('link'))
  assert.equal(readFileSync(target, 'utf-8'), entryText('/opt/Old.AppImage'))
  assert.equal(readFileSync(iconTarget, 'utf-8'), 'old-icon')
  assert.equal(lstatSync(place.entry).isSymbolicLink(), false)
  assert.equal(lstatSync(place.icon).isSymbolicLink(), false)
  assert.equal(readFileSync(place.entry, 'utf-8'), entryText(file))
  assert.equal(readFileSync(place.icon, 'utf-8'), 'png-content')
})

test('a failed add leaves no new files behind', () => {
  const place = menuPlace({}, fresh())
  assert.throws(() => addMenuEntry(place, '/opt/Vajra.AppImage', join(root, 'missing.png')))
  assert.equal(existsSync(place.entry), false)
  assert.equal(existsSync(place.icon), false)
  const blocked = menuPlace({}, fresh())
  mkdirSync(blocked.icon, { recursive: true })
  assert.throws(() => addMenuEntry(blocked, '/opt/Vajra.AppImage', iconSource('blocked')))
  assert.deepEqual(readdirSync(dirname(blocked.icon)), ['vajra-desktop.png'])
  assert.equal(existsSync(blocked.entry), false)
})

test('removing deletes only our entries, and missing files are no error', () => {
  const place = menuPlace({}, fresh())
  const file = '/opt/Vajra.AppImage'
  addMenuEntry(place, file, iconSource('remove'))
  removeMenuEntry(place)
  assert.equal(existsSync(place.entry), false)
  assert.equal(existsSync(place.icon), false)
  removeMenuEntry(place)
  const moved = menuPlace({}, fresh())
  addMenuEntry(moved, file, iconSource('moved'))
  writeFileSync(moved.entry, entryText('/opt/Old.AppImage'))
  removeMenuEntry(moved)
  assert.equal(existsSync(moved.entry), false)
  assert.equal(existsSync(moved.icon), false)
  const other = menuPlace({}, fresh())
  mkdirSync(dirname(other.entry), { recursive: true })
  mkdirSync(dirname(other.icon), { recursive: true })
  writeFileSync(other.entry, '[Desktop Entry]\nType=Application\nName=Vajra\nExec=/usr/bin/vajra\n')
  writeFileSync(other.icon, 'their-icon')
  removeMenuEntry(other)
  assert.equal(existsSync(other.entry), true)
  assert.equal(readFileSync(other.icon, 'utf-8'), 'their-icon')
})

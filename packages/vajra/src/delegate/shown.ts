import { covers, type Ceiling } from './ceiling.js'

export interface ConfigView {
  default: { read: boolean; write: boolean }
  files: Record<string, { read: boolean; write: boolean }>
}

function under(path: string, folder: string): boolean {
  return folder.endsWith('/') ? covers(folder, path) : path === folder
}

// What this session may do at one path: the longest rule over it, else the default.
function ownRight(own: ConfigView, path: string, right: 'read' | 'write'): boolean {
  let best = ''
  let value = own.default[right]
  for (const [key, rights] of Object.entries(own.files)) {
    if (under(path, key) && key.length > best.length) { best = key; value = rights[right] }
  }
  return value
}

// Lines for the start, so a ceiling wider than the session itself is a choice the developer sees.
export function rightsBeyondSession(ceiling: Ceiling, own: ConfigView): string[] {
  const missing = (entries: readonly string[], right: 'read' | 'write'): string[] => {
    const out = new Set<string>()
    for (const entry of entries) {
      if (!ownRight(own, entry, right)) out.add(entry)
      // A rule deeper down may take the right away from part of an entry the session otherwise has.
      else for (const [key, rights] of Object.entries(own.files)) if (!rights[right] && covers(entry, key) && !ceiling.hide.some(hidden => under(key, hidden))) out.add(key)
    }
    return [...out]
  }
  const read = missing(ceiling.read, 'read')
  const write = missing(ceiling.write, 'write')
  return [
    ...(read.length > 0 ? [`helpers: may read what this session cannot: ${read.join(', ')}`] : []),
    ...(write.length > 0 ? [`helpers: may propose changes where this session cannot write: ${write.join(', ')}`] : []),
  ]
}

import type { FilePermissions, PermissionsConfig, ProjectFileEntry } from './types.js'
import type { SandboxConfig, FileRule } from './config.js'

const _matchCache = new Map<string, boolean>()

function cacheKey(filePath: string, pattern: string): string {
  return `${filePath}\0${pattern}`
}

/** Test whether a project-relative file path matches a glob pattern. */
export function matchesPattern(filePath: string, pattern: string): boolean {
  const key = cacheKey(filePath, pattern)
  const cached = _matchCache.get(key)
  if (cached !== undefined) return cached

  let negated = false
  let pat = pattern

  if (pat.startsWith('!')) {
    negated = true
    pat = pat.slice(1)
  }

  const result = matchGlob(filePath, pat)
  const final = negated ? !result : result
  _matchCache.set(key, final)
  return final
}

function matchGlob(path: string, pattern: string): boolean {
  const pathSegments = path.split('/')
  const patternSegments = pattern.split('/')

  return matchSegments(pathSegments, patternSegments, 0, 0)
}

function matchSegments(
  path: string[],
  pattern: string[],
  pi: number,
  si: number,
): boolean {
  if (si >= pattern.length) {
    return pi >= path.length
  }

  const seg = pattern[si]

  if (seg === '**') {
    for (let skip = pi; skip <= path.length; skip++) {
      if (matchSegments(path, pattern, skip, si + 1)) {
        return true
      }
    }
    return false
  }

  if (pi >= path.length) {
    return false
  }

  if (!matchSegment(path[pi], seg)) {
    return false
  }

  return matchSegments(path, pattern, pi + 1, si + 1)
}

function matchSegment(pathSegment: string, patternSegment: string): boolean {
  return matchSimpleGlob(pathSegment, patternSegment, 0, 0)
}

function matchSimpleGlob(
  text: string,
  pat: string,
  ti: number,
  pi: number,
): boolean {
  if (ti >= text.length && pi >= pat.length) return true

  if (pi >= pat.length) return false

  const p = pat[pi]

  if (p === '*') {
    for (let skip = ti; skip <= text.length; skip++) {
      if (text[skip] === '/') break
      if (matchSimpleGlob(text, pat, skip, pi + 1)) return true
    }
    return false
  }

  if (p === '?') {
    if (ti >= text.length || text[ti] === '/') return false
    return matchSimpleGlob(text, pat, ti + 1, pi + 1)
  }

  if (ti >= text.length || text[ti] !== p) return false
  return matchSimpleGlob(text, pat, ti + 1, pi + 1)
}

export class CompiledRules {
  private rules: Array<{ pattern: string; negated: boolean; permissions: Partial<FilePermissions> }> = []
  private permCache = new Map<string, FilePermissions>()

  constructor(
    private defaultPermissions: FilePermissions,
    fileRules: readonly FileRule[],
  ) {
    for (const rule of fileRules) {
      const negated = rule.pattern.startsWith('!')
      const pattern = negated ? rule.pattern.slice(1) : rule.pattern
      this.rules.push({
        pattern,
        negated,
        permissions: {
          ...(rule.read !== undefined && { read: rule.read }),
          ...(rule.write !== undefined && { write: rule.write }),
          ...(rule.edit !== undefined && { edit: rule.edit }),
          ...(rule.delete !== undefined && { delete: rule.delete }),
        },
      })
    }
  }

  resolve(filePath: string): FilePermissions {
    const cached = this.permCache.get(filePath)
    if (cached) return cached

    const result = { ...this.defaultPermissions }

    for (const rule of this.rules) {
      const matched = matchesPattern(filePath, rule.pattern)
      const applies = rule.negated ? !matched : matched
      if (applies) {
        if (rule.permissions.read !== undefined) result.read = rule.permissions.read
        if (rule.permissions.write !== undefined) result.write = rule.permissions.write
        if (rule.permissions.edit !== undefined) result.edit = rule.permissions.edit
        if (rule.permissions.delete !== undefined) result.delete = rule.permissions.delete
      }
    }

    this.permCache.set(filePath, result)
    return result
  }

  clearCache(): void {
    this.permCache.clear()
  }
}

/** Resolve the effective file permissions for a path by applying rules in order. */
export function resolveFilePermission(
  config: SandboxConfig,
  filePath: string,
): FilePermissions {
  const result = { ...config.defaultPermissions }

  for (const rule of config.fileRules) {
    if (matchesPattern(filePath, rule.pattern)) {
      if (rule.read !== undefined) result.read = rule.read
      if (rule.write !== undefined) result.write = rule.write
      if (rule.edit !== undefined) result.edit = rule.edit
      if (rule.delete !== undefined) result.delete = rule.delete
    }
  }

  return result
}

/** Build a PermissionsConfig (the shape vajra-native expects) from a SandboxConfig. */
export function resolveFilePermissions(config: SandboxConfig): PermissionsConfig {
  const files: Record<string, FilePermissions> = {}

  const projectDir = config.projectDir
  const entries = scanProjectFiles(projectDir)

  const compiled = new CompiledRules(config.defaultPermissions, config.fileRules)

  for (const entry of entries) {
    const perm = compiled.resolve(entry)
    if (
      perm.read !== config.defaultPermissions.read ||
      perm.write !== config.defaultPermissions.write ||
      perm.edit !== config.defaultPermissions.edit ||
      perm.delete !== config.defaultPermissions.delete
    ) {
      files[entry] = perm
    }
  }

  return {
    version: 1,
    default: { ...config.defaultPermissions },
    files,
  }
}

function scanProjectFiles(projectDir: string): string[] {
  const files: string[] = []
  const SKIP_DIRS = new Set(['node_modules', '.git', 'target', '.next', 'dist', 'build', '__pycache__'])

  function walk(dir: string, relative: string) {
    let entries: import('node:fs').Dirent[]
    try {
      entries = require('node:fs').readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.sample.env') continue
      if (SKIP_DIRS.has(entry.name)) continue

      const path = relative ? `${relative}/${entry.name}` : entry.name

      if (entry.isDirectory()) {
        walk(require('node:path').join(dir, entry.name), path)
      } else if (entry.isFile()) {
        files.push(path)
      }
    }
  }

  walk(projectDir, '')
  return files
}

/** Filter a list of project file entries to only those the sandbox allows (read permission = true after applying rules). */
export function filterFileEntries(
  entries: ProjectFileEntry[],
  config: SandboxConfig,
): ProjectFileEntry[] {
  const compiled = new CompiledRules(config.defaultPermissions, config.fileRules)
  const visibleFiles = new Set(
    entries
      .filter((entry) => !entry.isDir && compiled.resolve(entry.path).read)
      .map((entry) => entry.path),
  )
  const visibleDirectories = new Set<string>()
  for (const file of visibleFiles) {
    let separator = file.lastIndexOf('/')
    while (separator >= 0) {
      const directory = file.slice(0, separator)
      visibleDirectories.add(directory)
      separator = directory.lastIndexOf('/')
    }
  }

  return entries.filter((entry) => entry.isDir
    ? visibleDirectories.has(entry.path)
    : visibleFiles.has(entry.path))
}

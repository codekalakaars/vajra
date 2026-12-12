import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, resolve, relative } from 'node:path'

export interface TaskChanges {
  taskId: string
  files: Map<string, string | null>
  timestamp: number
}

/** Tracks file modifications for rollback support. */
export class ChangeHistory {
  private changes = new Map<string, TaskChanges>()
  private projectDir: string | null

  constructor(projectDir?: string) {
    this.projectDir = projectDir ?? null
  }

  private resolvePath(filePath: string): string {
    if (!this.projectDir) return filePath
    const abs = resolve(this.projectDir, filePath)
    const rel = relative(this.projectDir, abs)
    if (rel.startsWith('..')) {
      throw new Error(`Path '${filePath}' resolves outside project directory`)
    }
    return abs
  }

  async recordBefore(taskId: string, filePath: string): Promise<void> {
    let taskChanges = this.changes.get(taskId)
    if (!taskChanges) {
      taskChanges = { taskId, files: new Map(), timestamp: Date.now() }
      this.changes.set(taskId, taskChanges)
    }

    if (taskChanges.files.has(filePath)) return

    const resolvedPath = this.resolvePath(filePath)

    try {
      const content = await readFile(resolvedPath, 'utf-8')
      taskChanges.files.set(filePath, content)
    } catch {
      taskChanges.files.set(filePath, null)
    }
  }

  recordCreated(taskId: string, filePath: string): void {
    let taskChanges = this.changes.get(taskId)
    if (!taskChanges) {
      taskChanges = { taskId, files: new Map(), timestamp: Date.now() }
      this.changes.set(taskId, taskChanges)
    }

    if (!taskChanges.files.has(filePath)) {
      taskChanges.files.set(filePath, null)
    }
  }

  async rollback(taskId: string): Promise<{ restored: string[]; deleted: string[] }> {
    const taskChanges = this.changes.get(taskId)
    if (!taskChanges) return { restored: [], deleted: [] }

    const restored: string[] = []
    const deleted: string[] = []

    for (const [filePath, originalContent] of taskChanges.files) {
      const resolvedPath = this.resolvePath(filePath)
      try {
        if (originalContent === null) {
          const { unlink } = await import('node:fs/promises')
          await unlink(resolvedPath)
          deleted.push(filePath)
        } else {
          await mkdir(dirname(resolvedPath), { recursive: true })
          await writeFile(resolvedPath, originalContent, 'utf-8')
          restored.push(filePath)
        }
      } catch {
      }
    }

    this.changes.delete(taskId)

    return { restored, deleted }
  }

  getTaskFiles(taskId: string): string[] {
    const taskChanges = this.changes.get(taskId)
    return taskChanges ? Array.from(taskChanges.files.keys()) : []
  }

  getOriginalContent(taskId: string, filePath: string): string | null | undefined {
    const taskChanges = this.changes.get(taskId)
    return taskChanges?.files.get(filePath)
  }

  hasChanges(taskId: string): boolean {
    const taskChanges = this.changes.get(taskId)
    return taskChanges ? taskChanges.files.size > 0 : false
  }

  getActiveTaskIds(): string[] {
    return Array.from(this.changes.keys())
  }

  clear(): void {
    this.changes.clear()
  }

  getSummary(): { taskId: string; files: string[] }[] {
    return Array.from(this.changes.values()).map(tc => ({
      taskId: tc.taskId,
      files: Array.from(tc.files.keys()),
    }))
  }
}

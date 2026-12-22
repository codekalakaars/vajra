import { safe } from '../activity/sanitize.js'
import type { AgentName } from '../guard/agents.js'

// The only code that knows one agent's own command line and output. The official program is run as it is.

export const MAX_SUMMARY_BYTES = 64 * 1024

export interface AgentReply {
  // The helper's last message, or null when it gave none.
  text: string | null
  // The agent's own word on what went wrong, or null.
  error: string | null
}

export interface HelperAdapter {
  // The task is only ever a file's content, never an argument: arguments can be read by other users of the machine, and taken for options.
  command: (model: string, taskFile: string) => string[]
  reply: (stdout: string) => AgentReply
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined
}

function cut(text: string, bytes: number): string {
  const all = Buffer.from(text)
  // Decoding again drops a character the cut went through.
  return all.length <= bytes ? text : `${all.subarray(0, bytes).toString('utf-8').replace(/\ufffd$/, '')}\n[cut here: the message was longer]`
}

// Checked against OpenCode 2.6.6: one JSON object a line; the reply is in "text" parts, and a failure is an "error" with a type and a message. The error's response body holds account details, so only those two are ever taken.
const opencode: HelperAdapter = {
  command: (model, taskFile) => ['opencode', 'run', '--auto', '--format', 'json', '--model', model, '--file', taskFile, 'Do the attached task'],
  reply: stdout => {
    let text: string | null = null
    let error: string | null = null
    for (const line of stdout.split('\n')) {
      let event: unknown
      try { event = JSON.parse(line) } catch { continue }
      const type = field(event, 'type')
      if (type === 'text') {
        const said = field(field(event, 'part'), 'text')
        if (typeof said === 'string' && said.trim() !== '') text = said
      } else if (type === 'error') {
        const what = field(event, 'error')
        const kind = field(what, 'type')
        const message = field(what, 'message')
        error = safe([kind, message].filter(part => typeof part === 'string').join(': ')).slice(0, 1000) || 'the agent reported an error'
      }
    }
    return { text: text === null ? null : cut(text, MAX_SUMMARY_BYTES), error }
  },
}

export const HELPER_ADAPTERS: Partial<Record<AgentName, HelperAdapter>> = { opencode }

import { basename } from 'node:path'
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

// Codex builds its own sandbox from namespaces, which Vajra refuses, so with it on every command fails. Vajra's session is what confines the helper.
const codex: HelperAdapter = {
  command: (model, taskFile) => [
    'codex', 'exec', '--json', '--sandbox', 'danger-full-access', '--model', model,
    `Read and complete the task in ${basename(taskFile)}.`,
  ],
  reply: stdout => {
    let text: string | null = null
    let error: string | null = null
    let failure: string | null = null
    for (const line of stdout.split('\n')) {
      let event: unknown
      try { event = JSON.parse(line) } catch { continue }
      const type = field(event, 'type')
      if (type === 'item.completed') {
        const item = field(event, 'item')
        const said = field(item, 'text')
        if (field(item, 'type') === 'agent_message' && typeof said === 'string' && said.trim() !== '') text = said
      } else if (type === 'error' || type === 'turn.failed') {
        // Other event fields may contain account details.
        const nested = field(field(event, 'error'), 'message')
        const message = [nested, field(event, 'message')].find(part => typeof part === 'string' && part.trim() !== '')
        const cleaned = message === undefined ? 'the agent reported an error' : safe(message).slice(0, 1000)
        if (type === 'turn.failed') failure = cleaned
        else error = cleaned
      } else if (type === 'turn.completed') {
        // Codex can recover after an error event. A reported turn failure is terminal.
        error = null
      }
    }
    return { text: text === null ? null : cut(text, MAX_SUMMARY_BYTES), error: failure ?? error }
  },
}

// Named one by one, so a tool added later stays out. Left out on purpose: agents and workflows of its own (they can use a model nobody allowed), web search (it runs at Anthropic, past the host list), and the tools that start agents in the cloud.
const CLAUDE_TOOLS = ['Bash', 'Edit', 'Glob', 'Grep', 'NotebookEdit', 'Read', 'Skill', 'TaskStop', 'Write']
// The user's account can have connectors (mail, drive), which Claude would otherwise load with the login.
const CLAUDE_SETTINGS = { disableClaudeAiConnectors: true, env: { DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } }

// Checked against Claude Code 2.1.358: one JSON object, of type "result"; a failure has is_error, whatever its subtype says. Its permission questions are off because nobody can answer them: Vajra's session is what confines the helper.
const claude: HelperAdapter = {
  command: (model, taskFile) => [
    'claude', '-p', '--output-format', 'json', '--no-session-persistence', '--dangerously-skip-permissions',
    '--strict-mcp-config', '--settings', JSON.stringify(CLAUDE_SETTINGS), '--model', model, '--tools', CLAUDE_TOOLS.join(','),
    '--', `Read and complete the task in ${basename(taskFile)}.`,
  ],
  reply: stdout => {
    let text: string | null = null
    let error: string | null = null
    for (const line of stdout.split('\n')) {
      let event: unknown
      try { event = JSON.parse(line) } catch { continue }
      if (field(event, 'type') !== 'result') continue
      const said = field(event, 'result')
      const words = typeof said === 'string' && said.trim() !== '' ? said : null
      const failed = field(event, 'is_error') !== false
      text = failed || words === null ? null : cut(words, MAX_SUMMARY_BYTES)
      error = failed ? safe(words ?? 'the agent reported an error').slice(0, 1000) : null
    }
    return { text, error }
  },
}

export const HELPER_ADAPTERS: Partial<Record<AgentName, HelperAdapter>> = { opencode, codex, claude }

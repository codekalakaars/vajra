import { basename } from 'node:path'
import { safe } from '../activity/sanitize.js'
import { isModelName } from './ceiling.js'
import { progressText } from './progress.js'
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
  // What one event of its output says it is doing or saying, for the developer to follow. Never the content of a file or a command's output.
  progress: (event: unknown) => (string | null)[]
  // Which events `reply` needs, for an agent whose output also repeats everything it read. Absent means all of it.
  keeps?: (event: unknown) => boolean
  // Variables that keep the agent from handing its task on to agents of its own, which could use a model nobody allowed. This is the agent's own switch, so it does not stop a command that calls the agent again.
  env?: (own: NodeJS.ProcessEnv) => Record<string, string>
  // Only one of it at a time, whatever the developer's limit.
  alone?: boolean
  // The agent's own command that prints the models it can use, and the names in what it prints. Or, for an agent without such a command, names to offer.
  models: { command: readonly string[]; names: (stdout: string) => string[] } | { known: readonly string[] }
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined
}

// A tool by its name and the one argument that says what it is about.
function toolText(name: unknown, input: unknown): string | null {
  if (typeof name !== 'string') return null
  const about = ['command', 'path', 'file_path', 'filePath', 'notebook_path', 'pattern', 'skill', 'name'].map(key => field(input, key)).find(value => typeof value === 'string' && value !== '')
  return progressText(about === undefined ? name : `${name}: ${about as string}`)
}

function cut(text: string, bytes: number): string {
  const all = Buffer.from(text)
  // Decoding again drops a character the cut went through.
  return all.length <= bytes ? text : `${all.subarray(0, bytes).toString('utf-8').replace(/\ufffd$/, '')}\n[cut here: the message was longer]`
}

// Checked against OpenCode 2.6.6: one JSON object a line; the reply is in "text" parts, and a failure is an "error" with a type and a message. The error's response body holds account details, so only those two are ever taken.
const NO_SUBAGENTS = { permissions: [{ action: 'subagent', resource: '*', effect: 'deny' }], experimental: { subagent_depth: 0 } }

const opencode: HelperAdapter = {
  // OpenCode reads this last, after the project's own settings (checked with 2.6.7), so nothing in the copy turns it on again.
  env: own => {
    let settings: Record<string, unknown> = {}
    try {
      const value: unknown = JSON.parse(own.OPENCODE_CONFIG_CONTENT ?? '{}')
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) settings = value as Record<string, unknown>
    } catch { /* the user's own is not plain JSON, and cannot be added to */ }
    const { permissions, experimental } = settings
    return {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        ...settings,
        permissions: [...(Array.isArray(permissions) ? permissions : []), ...NO_SUBAGENTS.permissions],
        experimental: { ...(typeof experimental === 'object' && experimental !== null ? experimental : {}), ...NO_SUBAGENTS.experimental },
      }),
    }
  },
  models: {
    command: ['opencode', 'models'],
    names: stdout => stdout.split('\n').map(line => line.trim()).filter(line => line.includes('/') && isModelName(line)),
  },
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
  progress: event => {
    const part = field(event, 'part')
    if (field(event, 'type') === 'text') return [progressText(field(part, 'text'))]
    return field(event, 'type') === 'tool_use' ? [toolText(field(part, 'tool'), field(field(part, 'state'), 'input'))] : []
  },
}

// Codex builds its own sandbox from namespaces, which Vajra refuses, so with it on every command fails. Vajra's session is what confines the helper.
const codex: HelperAdapter = {
  // OpenAI asks that one login is not shared by jobs running at once (learn.chatgpt.com/docs/auth/ci-cd-auth, 2026-12-27).
  alone: true,
  models: {
    command: ['codex', 'debug', 'models'],
    names: stdout => {
      let catalog: unknown
      try { catalog = field(JSON.parse(stdout), 'models') } catch { return [] }
      if (!Array.isArray(catalog)) return []
      return catalog.filter(entry => field(entry, 'visibility') !== 'hide').map(entry => field(entry, 'slug')).filter(isModelName)
    },
  },
  command: (model, taskFile) => [
    'codex', 'exec', '--json', '--sandbox', 'danger-full-access', '--model', model,
    // Or it could hand the task on to a model nobody allowed. The second is needed because it overrides the first (0.180.0).
    '--no-subagents', '--disable', 'multi_agent_v2',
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
  progress: event => {
    const item = field(event, 'item')
    const kind = field(item, 'type')
    const type = field(event, 'type')
    if (type === 'item.started' && kind === 'command_execution') return [toolText('command', item)]
    if (type !== 'item.completed') return []
    if (kind === 'agent_message') return [progressText(field(item, 'text'))]
    const changes = field(item, 'changes')
    return kind === 'file_change' && Array.isArray(changes) ? changes.slice(0, 5).map(change => toolText('change', change)) : []
  },
}

// Named one by one, so a tool added later stays out. Left out on purpose: agents and workflows of its own (they can use a model nobody allowed), web search (it runs at Anthropic, past the host list), and the tools that start agents in the cloud.
const CLAUDE_TOOLS = ['Bash', 'Edit', 'Glob', 'Grep', 'NotebookEdit', 'Read', 'Skill', 'TaskStop', 'Write']
// The user's account can have connectors (mail, drive), which Claude would otherwise load with the login.
const CLAUDE_SETTINGS = { disableClaudeAiConnectors: true, env: { DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } }

// Checked against Claude Code 2.1.358: one JSON object a line, the last of type "result"; a failure has is_error, whatever its subtype says. Its permission questions are off because nobody can answer them: Vajra's session is what confines the helper.
const claude: HelperAdapter = {
  // Claude Code 2.1.358 has no command that lists them. The first three always mean the latest of their kind.
  models: { known: ['haiku', 'sonnet', 'opus', 'claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-2'] },
  command: (model, taskFile) => [
    'claude', '-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--dangerously-skip-permissions',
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
  progress: event => {
    const content = field(field(event, 'message'), 'content')
    if (field(event, 'type') !== 'assistant' || !Array.isArray(content)) return []
    return content.map(block => (field(block, 'type') === 'tool_use' ? toolText(field(block, 'name'), field(block, 'input')) : field(block, 'type') === 'text' ? progressText(field(block, 'text')) : null))
  },
  keeps: event => field(event, 'type') === 'result',
}

export const HELPER_ADAPTERS: Partial<Record<AgentName, HelperAdapter>> = { opencode, codex, claude }

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, connect, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { projectCacheDir } from '../../session/caches.js'
import { removeTree } from '../../session/remove-tree.js'
import { Brain } from './brain.js'
import { HANDS_COMMAND, slotName, withoutKeys } from './places.js'

// OpenAI calls the split between `app-server` and `exec-server` experimental, so each time the shared Codex is about to start, this looks whether it still holds. A result is not kept: what `codex` on PATH leads to can change without its looking any different. It is done with that very program, real sandboxes, a stand-in for the model and no sign-in. Were a command to run in the brain instead of the hands, it would run beside the login.

const cli = fileURLToPath(new URL('../../cli/index.js', import.meta.url))
const MODEL = 'gpt-6.2-sol'
const MS = 90_000
// Printed only where a command really ran: the call itself does not hold it.
const RAN = 'ran-42'
const PROOF = 'echo ran-$((6*7))'

function pair(folder: string): Promise<[Socket, Socket]> {
  const path = join(folder, 'pair.sock')
  return new Promise((done, fail) => {
    const server = createServer(one => { server.close(); done([one, other]) })
    server.on('error', fail)
    server.listen(path)
    const other = connect(path)
    other.on('error', fail)
  })
}

// Null when it holds, else what did not.
export async function checkSplit(given: NodeJS.ProcessEnv): Promise<string | null> {
  const env = withoutKeys(given)
  const root = mkdtempSync(join(tmpdir(), 'vajra-codex-check-'))
  chmodSync(root, 0o700)
  const work = join(root, 'work')
  const home = join(root, 'home')
  const marker = randomBytes(12).toString('hex')
  mkdirSync(work, { mode: 0o700 })
  writeFileSync(join(work, 'marker'), marker)
  const policy = join(root, 'policy.json')
  writeFileSync(policy, JSON.stringify({ version: 1, git: 'read-only', default: { read: true, write: false, delete: false }, network: { mode: 'restricted', presets: [], allow: [] }, env: { mode: 'filtered' } }), { mode: 0o600 })
  let brain: Brain | null = null
  const ask = async (started: Brain, calls: unknown[], withHands: boolean): Promise<{ outputs: string[]; tools: string }> => {
    const [ours, theirs] = await pair(root)
    const hands = !withHands ? null : spawn(process.execPath, [cli, 'run', '--headless', '--stop-with-parent', '--no-trace', '--no-config-grants', '--lock-agent-settings', '--agent-apart', '--project', work, '--policy', policy, '--agent', 'codex', '--name', 'codex-check', '--', ...HANDS_COMMAND], { cwd: '/', env: { ...env, VAJRA_DASHBOARD: '0' }, stdio: ['pipe', 'pipe', 'ignore'] })
    if (hands === null) theirs.end()
    else {
      hands.stdin.on('error', () => {})
      theirs.pipe(hands.stdin)
      hands.stdout.pipe(theirs)
    }
    try {
      let text: string | null = null
      await new Promise<void>((done, fail) => {
        const timer = setTimeout(() => { stop(); fail(new Error('it took too long')) }, MS)
        const stop = started.start({
          ...(withHands ? {} : { evenAlone: true as const }), model: MODEL, cwd: work, prompt: `VAJRA-CHECK ${JSON.stringify(calls)}`,
          event: event => { const item = event.item as { type?: string; text?: string } | undefined; if (item?.type === 'agent_message') text = item.text ?? null },
          ended: why => { clearTimeout(timer); if (why === null) done(); else fail(new Error(why)) },
        }, ours)
      })
      const said = JSON.parse(text ?? '{"outputs":[],"tools":""}') as { outputs: unknown[]; tools: string }
      return { outputs: said.outputs.map(one => JSON.stringify(one)), tools: said.tools }
    } finally {
      theirs.destroy()
      hands?.kill('SIGTERM')
    }
  }
  try {
    brain = await Brain.start({ home, env, standIn: true })
    const command = (cmd: string, more: Record<string, unknown> = {}): unknown => ({ name: 'exec_command', arguments: { cmd, yield_time_ms: 8000, ...more } })
    const secret = join(home, 'config.toml')
    const { outputs, tools } = await ask(brain, [
      command(`cat marker; ${PROOF}`), command(PROOF, { environment_id: 'local' }), command(PROOF, { environment_id: slotName(7) }), command(`cat '${secret}'; echo end`),
    ], true)
    const [mine = '', local = '', other = '', brainFile = ''] = outputs
    if (!mine.includes(marker) || !mine.includes(RAN)) return 'a command did not run in the helper\'s sandbox'
    if (local.includes(RAN) || other.includes(RAN)) return 'a helper could choose where its command runs'
    if (!brainFile.includes('end') || brainFile.includes('cli_auth')) return 'a helper could read a file of the shared Codex'
    if (/spawn_agent|"web_search/.test(tools)) return 'it offers tools that act outside the helper\'s sandbox'
    const without = await ask(brain, [command(PROOF)], false)
    if (without.outputs.length !== 1 || without.outputs[0]?.includes(RAN) === true) return 'a command ran although the helper\'s sandbox was gone'
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  } finally {
    brain?.close()
    await brain?.gone
    removeTree(projectCacheDir(work, env.HOME ?? homedir()))
    removeTree(root)
  }
}

import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Command } from 'commander'
import { forgetSignIn, helperCodexHome, signedIn, withoutKeys, writeHome } from '../delegate/codex/places.js'
import { runService, stopService } from '../delegate/codex/service.js'
import { signInPage } from '../delegate/codex/sign-in-page.js'
import { executablesOnPath } from '../guard/agents.js'
import { projectCacheDir } from '../session/caches.js'
import { removeTree } from '../session/remove-tree.js'
import { openBrowser } from '../ui/browser.js'
import { printWrapped } from './format.js'

const fail = (message: string): void => { printWrapped(`vajra: helper-login: ${message}`, process.stderr); process.exitCode = 1 }
const say = (message: string): void => { printWrapped(message, process.stdout) }

/** Shows what Codex prints, and opens the sign-in page in it once. */
function follow(child: ChildProcess): void {
  let printed: string | null = ''
  const streams = [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const
  for (const [from, to] of streams) {
    from?.on('data', (data: Buffer) => {
      to.write(data)
      if (printed === null) return
      printed = (printed + data.toString()).slice(-16_384)
      const page = signInPage(printed)
      if (page === null) return
      printed = null
      void openBrowser(page).then(opened => say(opened ? '\nThe sign-in page opens in your browser. If it does not, open the address above yourself.' : '\nNo browser could be opened from here. Open the address above in a browser on this machine, or stop this and use `vajra helper-login --device`.'))
    })
  }
}

// Codex's own sign-in, in a session that reaches only what it needs. Its browser page answers to port 1455 of this machine.
async function signIn(home: string, device: boolean): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-codex-login-'))
  chmodSync(dir, 0o700)
  try {
    writeHome(home, join(dir, 'none'))
    const policy = join(home, 'policy.json')
    writeFileSync(policy, JSON.stringify({ version: 1, git: 'read-only', default: { read: true, write: false, delete: false }, network: { mode: 'restricted', presets: ['chatgpt'], allow: [] }, env: { mode: 'filtered' } }), { mode: 0o600 })
    const env = withoutKeys(process.env)
    const child = spawn(process.execPath, [
      fileURLToPath(new URL('./index.js', import.meta.url)), 'run', '--headless', '--stop-with-parent', '--no-trace', '--no-config-grants', '--policy', policy, '--project', dir, '--agent', 'codex', '--codex-for-helpers', '--name', 'codex-sign-in',
      ...(device ? [] : ['--publish', '1455']), '--', 'codex', 'login', ...(device ? ['--device-auth'] : []),
    ], { cwd: '/', env: { ...env, CODEX_HOME: home, VAJRA_DASHBOARD: '0' }, stdio: device ? 'inherit' : ['inherit', 'pipe', 'pipe'] })
    follow(child)
    // Ctrl-C reaches the session too; the others are passed on, so that this one can clean up after it.
    const pass = (signal: NodeJS.Signals): void => { if (signal !== 'SIGINT') child.kill(signal) }
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
    for (const signal of signals) process.on(signal, pass)
    try {
      return await new Promise<number>(done => { child.on('error', () => done(1)); child.on('close', code => done(code ?? 1)) })
    } finally {
      for (const signal of signals) process.off(signal, pass)
    }
  } finally {
    removeTree(projectCacheDir(dir, process.env.HOME ?? homedir()))
    removeTree(dir)
  }
}

export function helperLoginCommand(): Command {
  return new Command('helper-login')
    .description('Sign in to Codex for helpers: one ChatGPT sign-in, used by nothing else, that every Codex helper shares. Your own Codex sign-in is not touched')
    .option('--device', 'Sign in with a code on another device, for a machine without a browser')
    .option('--status', 'Say whether there is a sign-in for helpers')
    .option('--remove', 'Remove the sign-in, and stop the helpers that use it')
    .action(async (options: { device?: boolean; status?: boolean; remove?: boolean }) => {
      const home = helperCodexHome()
      if ([options.device, options.status, options.remove].filter(one => one === true).length > 1) return fail('choose one of --device, --status and --remove')
      if ((process.env.VAJRA_GUARD ?? '') !== '') return fail('run this outside the Vajra session: the sign-in is kept where no session can reach it')
      if (options.status === true) return say(signedIn(home) ? 'Codex helpers have a sign-in of their own.' : 'Codex helpers have no sign-in yet. Run `vajra helper-login` to make one.')
      if (options.remove === true) {
        await stopService(process.env)
        return say(forgetSignIn(home) ? 'The sign-in for Codex helpers is removed from this machine. To end it at OpenAI as well, sign it out in your ChatGPT security settings.' : 'There was no sign-in for Codex helpers.')
      }
      if (executablesOnPath('codex', process.env.PATH ?? '').length === 0) return fail('Codex is not installed')
      await stopService(process.env)
      const code = await signIn(home, options.device === true)
      if (code !== 0 || !signedIn(home)) return fail('no new sign-in was made')
      say('Done. Codex helpers now share this sign-in, and each still works in a sandbox of its own.')
    })
}

// Started by the first Codex helper; see delegate/codex/service.ts.
export function codexServiceCommand(): Command {
  return new Command('codex-service').action(async () => { 
    await runService()
    // Whatever a helper left open is no reason to stay.
    process.exit(0)
  })
}

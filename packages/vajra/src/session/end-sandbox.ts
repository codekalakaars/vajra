import { readdirSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'

// Bubblewrap's inner process ties its life to the outer one only after the view is built. If the outer one dies before that, the inner one is left behind: either stuck, or going on to start the program with no Vajra around it.
// Nothing links the two any more by then, so the inner one is found by its command line, which names the home folder made for this one launch under a random name. Only bubblewrap itself is matched, by the option every launch starts with and not by its file name, which the machine decides; it is process 1 of its PID namespace, so ending it ends everything inside.
const HOME_STAGE = /^vajra-home-[A-Za-z0-9]+$/
const ATTEMPTS = 100
const PAUSE_MS = 10

function sandboxesUsing(homeStage: string): number[] {
  const found: number[] = []
  let entries: string[]
  try { entries = readdirSync('/proc') } catch { return found }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const args = readFileSync(`/proc/${entry}/cmdline`, 'utf-8').split('\0')
      if (args[1] === '--die-with-parent' && args.includes(homeStage)) found.push(Number(entry))
    } catch {}
  }
  return found
}

// Looks again after every kill, because the outer process can have started the inner one between the look and the kill. True once `quietLooks` looks in a row find none: one is enough when the outer process is known to be gone, more are needed when it may only just be starting.
export function endSandbox(homeStage: string, quietLooks = 1): boolean {
  if (!homeStage.startsWith('/') || !HOME_STAGE.test(basename(homeStage))) return true
  let quiet = 0
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const left = sandboxesUsing(homeStage)
    quiet = left.length === 0 ? quiet + 1 : 0
    if (quiet >= quietLooks) return true
    for (const pid of left) { try { process.kill(pid, 'SIGKILL') } catch {} }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS)
  }
  return false
}

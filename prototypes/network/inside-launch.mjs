#!/usr/bin/env node
// Start the relay in the new namespace before the test shell; it inherits no host routes.
import { spawn } from 'node:child_process'
import net from 'node:net'
const relay = spawn(process.execPath, ['prototypes/network/relay.mjs'], { stdio: 'ignore' })
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
try {
  let listening = false
  for (let i = 0; i < 50; i++) {
    listening = await new Promise(resolve => { const s = net.connect(18080, '127.0.0.1'); s.once('connect', () => { s.destroy(); resolve(true) }); s.once('error', () => resolve(false)) })
    if (listening) break
    await wait(20)
  }
  if (!listening) throw new Error('relay failed to bind 127.0.0.1:18080')
  const test = spawn(process.execPath, ['prototypes/network/inside.mjs'], { stdio: 'inherit', env: process.env })
  process.exitCode = await new Promise(resolve => test.once('exit', code => resolve(code ?? 1)))
} finally {
  relay.kill('SIGTERM')
}

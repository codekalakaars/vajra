#!/usr/bin/env node
// The guard confines this process, so it must run as its own process.
import { runGuarded } from '../../dist/guard/launch.js'

const options = JSON.parse(process.argv[2] ?? '{}')
process.exitCode = await runGuarded({
  allowRead: [],
  allowWrite: [],
  dryRun: false,
  quiet: true,
  write: line => process.stderr.write(`${line}\n`),
  ...options,
})

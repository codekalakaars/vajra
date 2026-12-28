import { connect } from 'node:net'

// Started by the brain inside its sandbox as a thread's place to run commands. It only carries bytes between Codex and the socket Vajra put there, where the helper's session is joined to it.

const [, , path, slot] = process.argv
if (path === undefined || slot === undefined) process.exit(2)
const socket = connect(path)
socket.on('connect', () => {
  socket.write(`${slot}\n`)
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
})
socket.on('close', () => process.exit(0))
socket.on('error', () => process.exit(1))
process.stdout.on('error', () => process.exit(0))

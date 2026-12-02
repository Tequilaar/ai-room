// Runs inside agy as a lifecycle hook of the AI Room Neon seat (registered in the seat's own private HOME,
// never globally). It forwards the event to the seat over a local socket and prints the seat's answer.
// If the seat cannot be reached, a tool step is denied and nothing is injected.
import { createConnection } from 'node:net'

const kind = ['invocation', 'stop'].includes(process.argv[2]) ? process.argv[2] : 'tool'
// Unreachable seat: a tool step is denied, nothing is injected, and the agent is left to stop.
const fallback = kind === 'tool' ? { decision: 'deny', reason: 'AI Room 没有在等这一步，已拒绝。' } : {}
let finished = false
const done = answer => {
  if (finished) return
  finished = true
  process.stdout.write(JSON.stringify(answer && typeof answer === 'object' ? answer : fallback))
}
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => { if (input.length < 1024 * 1024) input += chunk })
process.stdin.on('end', () => {
  const path = process.env.AIROOM_NEON_HOOK
  let payload
  try { payload = JSON.parse(input) } catch { return done(fallback) }
  if (!path) return done(fallback)
  const socket = createConnection(path)
  let reply = ''
  socket.setEncoding('utf8')
  socket.on('connect', () => socket.write(JSON.stringify({ kind, payload }) + '\n'))
  socket.on('data', chunk => {
    reply += chunk
    const end = reply.indexOf('\n')
    if (end < 0) return
    try { done(JSON.parse(reply.slice(0, end))) } catch { done(fallback) }
    socket.end()
  })
  socket.on('error', () => done(fallback))
  socket.on('close', () => done(fallback))
})

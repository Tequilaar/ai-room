// Test peer only: every byte stays in these two independent in-memory streams.
// Never used by a production dispatch. No subprocess, network or account lookup.
import { PassThrough, Writable } from 'node:stream'

export function createFixturePeer({
  selection = { model: 'fixture-neon', effort: 'fixture-standard' },
  initialSelection = selection,
  reply = 'ACK',
  onPrompt,
} = {}) {
  const sessionId = 'fixture-neon-session'
  const readable = new PassThrough()
  const requests = []
  let current = { ...initialSelection }
  const opts = () => [
    ['model', 'model', 'model'], ['reasoning', 'thought_level', 'effort'],
  ].map(([id, category, key]) => ({
    id, category, type: 'select', name: id, currentValue: current[key],
    options: [...new Set([initialSelection[key],selection[key]])].map(value => ({ value, name: value })),
  }))
  const publish = frame => readable.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const respond = (id, result) => publish({ id, result })
  const notify = (update, target = sessionId) => publish({ method: 'session/update', params: { sessionId: target, update } })
  let buffer = ''
  const writable = new Writable({
    write(chunk, encoding, done) {
      buffer += chunk.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop()
      try {
        for (const line of lines) {
          const message = JSON.parse(line)
          requests.push(message)
          if (message.method === 'initialize')
            respond(message.id, { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'Antigravity ACP Server', version: 'fixture' } })
          if (message.method === 'session/new') respond(message.id, { sessionId, configOptions: opts() })
          if (message.method === 'session/set_config_option') {
            current = { ...current, [message.params.configId === 'model' ? 'model' : 'effort']: message.params.value }
            respond(message.id, { configOptions: opts() })
          }
          if (message.method === 'session/prompt') {
            if (onPrompt) onPrompt(message, peer)
            else {
              notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } })
              respond(message.id, { stopReason: 'end_turn' })
            }
          }
        }
        done()
      } catch (error) { done(error) }
    },
  })
  const peer = { readable, writable, requests, notify, respond, publish, sessionId,
    disconnect: () => readable.end() }
  return peer
}

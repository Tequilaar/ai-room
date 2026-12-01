import { randomUUID } from 'node:crypto'
import { runAcpTurn } from '../providers/neon/acp.mjs'
import { createFixturePeer } from '../providers/neon/fixture-peer.mjs'
import { createResultReader } from '../providers/claude/signals.mjs'
import { createCodexFixture } from '../providers/codex/fixture.mjs'

// Explicit test data. These selections do not describe anyone's live account.
export const fixtureSelections = Object.freeze({
  neon: Object.freeze({ model: 'gemini-4-neon', effort: 'high' }),
  claude: Object.freeze({ model: 'claude-sonnet-5-5', effort: 'high' }),
  codex: Object.freeze({ model: 'fixture-codex', effort: 'medium' }),
})

function requestText(input) {
  return JSON.stringify({
    taskId: input.taskId, operationId: input.opId, original: input.text,
    handoffs: input.handoffs.map(({ seat, eventId, opId, text }) => ({ seat, eventId, opId, text })),
  })
}

function syntheticOutput(seat, input) {
  const sources = input.handoffs.map(item => item.eventId)
  const title = { neon: '需求清单', claude: '执行稿', codex: '验收报告' }[seat]
  return [title, input.taskId, '原文：' + input.text, '交接依据：' + sources.join('、')].join('\n')
}

// Injection for local tests only. No command, credentials, subprocess or live network peer.
export function createRelayFixture({ disconnectAt = null, duplicateReceipts = false } = {}) {
  const trace = []
  const codexJournal = new Map()
  const providers = {}
  for (const seat of Object.keys(fixtureSelections)) {
    const expected = fixtureSelections[seat]
    providers[seat] = {
      async inspect({ selection }) {
        const ready = selection?.model === expected.model && selection?.effort === expected.effort
        return {
          provider: seat, state: ready ? 'ready' : 'blocked',
          code: ready ? 'fixture_ready' : 'fixture_selection_unavailable',
          reason: ready ? '本地合成协议对端就绪' : '所选型号或档位不在合成协议对端目录',
          facts: { source: 'protocol-fixture', selection: { ...expected } },
        }
      },
      async execute(input) {
        const payload = requestText(input)
        const reply = syntheticOutput(seat, input)
        const record = {
          seat, taskId: input.taskId, opId: input.opId, payload,
          selection: { ...input.selection }, wire: [],
        }
        trace.push(record)
        let nativeSessionId
        let text
        let model
        let effort

        if (seat === 'neon') {
          const peer = createFixturePeer({
            selection: expected, reply,
            onPrompt: disconnectAt === 'neon' ? (_request, connection) => connection.disconnect() : undefined,
          })
          try {
            const result = await runAcpTurn({
              readable: peer.readable, writable: peer.writable, selection: input.selection,
              text: payload, cwd: '/synthetic/ai-room', timeoutMs: 2000, signal: input.signal,
            })
            if (result.status !== 'completed') throw new Error('合成 ACP 会话中断：' + result.reason)
            nativeSessionId = result.sessionId
            text = result.text
            model = result.sessionSelection?.model
            effort = result.sessionSelection?.effort
            record.selectionEvidence = result.sessionSelection?.source
          } finally {
            record.wire = structuredClone(peer.requests)
            peer.disconnect()
          }
        } else if (seat === 'claude') {
          // The Claude adapter reads native output, without implementing a live prompt sender.
          const sessionId = randomUUID()
          const inputUuid = randomUUID()
          const reader = createResultReader({ sessionId, inputUuid, model: input.selection.model })
          record.wire.push({
            type: 'user', session_id: sessionId, uuid: inputUuid,
            message: { role: 'user', content: payload }, parent_tool_use_id: null,
          })
          const assistant = {
            type: 'assistant', session_id: sessionId, uuid: randomUUID(), user_message_uuid: inputUuid,
            parent_tool_use_id: null, message: {
              type: 'message', id: 'msg_airoom_fixture', role: 'assistant', model: expected.model,
              content: [{ type: 'text', text: reply }], stop_reason: 'end_turn',
            },
          }
          reader.push(assistant)
          if (duplicateReceipts) reader.push(assistant)
          if (disconnectAt !== 'claude') {
            const terminal = {
              type: 'result', uuid: randomUUID(), session_id: sessionId, user_message_uuid: inputUuid,
              user_message_uuids: [inputUuid], subtype: 'success', is_error: false,
              num_turns: 1, result: reply, fast_mode_state: 'off',
            }
            reader.push(terminal)
            if (duplicateReceipts) reader.push(terminal)
          }
          const result = reader.finish()
          if (result.state !== 'completed') throw new Error('合成 Claude 终态未经确认：' + result.reason)
          nativeSessionId = sessionId
          text = result.text
          model = result.model
          // Effort was selected in the fixture session. There is no effort field on this result.
          effort = expected.effort
          record.selectionEvidence = 'assistant_model_and_synthetic_session_effort'
        } else {
          const peer = createCodexFixture({
            mode: disconnectAt === 'codex' ? 'disconnect' : duplicateReceipts ? 'duplicate' : 'success',
            journal: codexJournal, selection: expected, reply,
          })
          try {
            const result = await peer.session.dispatch({
              operationId: input.opId, selection: input.selection, text: payload,
            })
            if (result.state !== 'completed') throw new Error('合成 Codex 终态未经确认：' + result.code)
            nativeSessionId = result.threadId
            text = result.text
            model = result.model
            effort = result.effort
            record.selectionEvidence = result.selectionEvidence
          } finally {
            record.wire = structuredClone(peer.trace)
            await peer.close()
          }
        }
        return { taskId: input.taskId, opId: input.opId, nativeSessionId, text, model, effort,
          selectionEvidence: { model: seat === 'claude' ? 'response' : 'session', effort: 'session' } }
      },
    }
  }
  return { providers, trace }
}

// In-memory stand-ins for the three seats, used by the "protocol-fixture" room mode, the browser
// check and the relay tests. No command, credentials, subprocess or network.

// Explicit test data. These selections do not describe anyone's live account.
export const fixtureSelections = Object.freeze({
  neon: Object.freeze({ model: 'gemini-4-neon-high', effort: 'high' }),
  claude: Object.freeze({ model: 'claude-sonnet-5-5', effort: 'high' }),
  codex: Object.freeze({ model: 'fixture-codex', effort: 'medium' }),
})
export const fixtureCatalogs = Object.freeze(Object.fromEntries(Object.entries(fixtureSelections).map(([seat, choice]) =>
  [seat, [{ model: choice.model, label: choice.model, efforts: [choice.effort] }, { model: seat + '-fixture-alt', label: seat + ' 备用', efforts: ['low', 'high'] }]])))

// What the seat would have been sent, kept as one JSON payload so tests can check every field.
function requestText(input) {
  return JSON.stringify({
    taskId: input.taskId, operationId: input.opId, original: input.text,
    handoffs: input.handoffs.map(({ seat, eventId, opId, text }) => ({ seat, eventId, opId, text })),
  })
}

function syntheticOutput(seat, input) {
  const sources = input.handoffs.map(item => item.eventId)
  const title = { neon: '需求清单', claude: '执行稿', codex: '验收报告' }[seat]
  return ['## ' + title, input.taskId, '原文：' + input.text, '交接依据：' + sources.join('、')].join('\n')
}

export function createRelayFixture({ disconnectAt = null } = {}) {
  const trace = []
  const providers = {}
  for (const seat of Object.keys(fixtureSelections)) {
    const expected = fixtureSelections[seat]
    providers[seat] = {
      async inspect({ selection }) {
        const ready = selection?.model === expected.model && selection?.effort === expected.effort
        return {
          provider: seat, state: ready ? 'ready' : 'blocked',
          code: ready ? 'fixture_ready' : 'fixture_selection_unavailable',
          reason: ready ? '本地合成对端就绪' : '所选型号或档位不在合成对端目录',
          facts: { source: 'protocol-fixture', selection: { ...expected } },
        }
      },
      async catalog() { return structuredClone(fixtureCatalogs[seat]) },
      async execute(input) {
        const payload = requestText(input)
        trace.push({ seat, taskId: input.taskId, opId: input.opId, payload, selection: { ...input.selection } })
        const reply = syntheticOutput(seat, input)
        // Stream the reply in two pieces, as the real seats do.
        input.onDelta?.(reply.slice(0, 8))
        input.onDelta?.(reply.slice(8))
        if (disconnectAt === seat) throw new Error('合成对端在终态前断开')
        return { taskId: input.taskId, opId: input.opId, nativeSessionId: 'fixture-' + seat + '-' + input.opId,
          text: reply, model: expected.model, effort: expected.effort,
          selectionEvidence: { model: 'session', effort: 'session' } }
      },
    }
  }
  return { providers, trace }
}

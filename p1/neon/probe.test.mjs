import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runFixture, SYNTHETIC_PROMPT } from './probe.mjs'

// Only this synthetic transcript ever enters the probe. No process or account is involved.
const transcript = JSON.parse(readFileSync(new URL('./fixtures/happy.json', import.meta.url), 'utf8'))
const fresh = () => structuredClone(transcript)

test('advertised capabilities never grant tools or send extra requests', () => {
  const input = fresh()
  input.frames[0].result.agentCapabilities = {
    loadSession: true, promptCapabilities: { image: true, audio: true }, mcpCapabilities: { http: true },
  }
  const result = runFixture(input)
  assert.equal(result.status, 'completed')
  assert.deepEqual(result.sent.map((frame) => frame.method), ['initialize', 'session/new', 'session/prompt'])
  assert.deepEqual(result.sent[1].params.mcpServers, [])
  input.frames[0].result.agentCapabilities.mcpCapabilities.http = 'unknown'
  assert.ok(!runFixture(input).sent.some((frame) => frame.method === 'session/prompt'))
})

test('a terminal error cannot be relabelled cancelled by a duplicate late response', () => {
  const input = fresh()
  input.frames[input.frames.length - 1] = { jsonrpc: '2.0', id: 3, error: { code: -32603, message: 'Fixture failure' } }
  input.frames.push({ jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } })
  const result = runFixture(input)
  assert.equal(result.status, 'stopped')
  assert.equal(result.remote, 'unknown')
  assert.ok(!result.sent.some((frame) => frame.method === 'session/cancel'))
})
const requests = (result, method) => result.sent.filter(frame => frame.method === method)
const isResponse = (frame, id) => frame.id === id && !Object.hasOwn(frame, 'method')

function beforeReply(input, id, ...extra) {
  const index = input.frames.findIndex(frame => isResponse(frame, id))
  assert.notEqual(index, -1, 'Expected response to request ' + id)
  input.frames.splice(index, 0, ...extra)
  return input
}

function update(sessionId, details) {
  return { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: details } }
}

function assertBlocked(result) {
  assert.equal(result.status, 'blocked')
  assert.deepEqual(result.sent, [], 'Before qualification, even initialize is prohibited')
  assert.equal(result.remote, 'not_started')
  assert.equal(result.text, '')
}

function assertStopped(result, prompts) {
  assert.equal(result.status, 'stopped')
  assert.equal(requests(result, 'session/prompt').length, prompts, 'No retry, replay or model switch')
  assert.ok(requests(result, 'session/cancel').length <= 1, 'No repeated cancellation')
  assert.equal(result.text, '', 'Unexpected or partial output cannot become a verified reply')
  assert.ok(result.reason)
}

test('without an explicit model and tier even a matching picker and provider policy cannot start the probe', () => {
  for (const selection of [undefined, null, {}, { model: 'fixture-neon' },
    { model: 'auto', variant: 'fixture-standard' }, { model: 'fixture-neon', variant: 'default' }]) {
    const result = runFixture({ ...fresh(), selection })
    assertBlocked(result)
    assert.equal(result.reason, 'selection_required')
    assert.deepEqual(result.missing, ['selection'])
  }
})

test('changing the explicit pair requires matching pins, whole-turn policy and negotiated configuration', () => {
  const input = fresh()
  assert.equal(runFixture(input).status, 'completed')
  const changed = { model: 'fixture-alternate', variant: 'fixture-high' }
  input.selection = changed
  let result = runFixture(input)
  assertBlocked(result)
  assert.deepEqual(new Set(result.missing), new Set(['model', 'variant', 'noFallback']))

  input.evidence.model.value = changed.model
  input.evidence.variant.value = changed.variant
  result = runFixture(input)
  assertBlocked(result)
  assert.deepEqual(result.missing, ['noFallback'])

  Object.assign(input.evidence.noFallback, changed)
  const config = input.frames.find(frame => isResponse(frame, 2)).result.configOptions
  for (const [option, id] of [[config[0], changed.model], [config[1], changed.variant]]) {
    option.options.push({ name: id, value: id })
    result = runFixture(input)
    assertStopped(result, 0)
    assert.equal(result.reason, 'model_or_variant_unverified')
    assert.equal(requests(result, 'session/set_config_option').length, 0)
    option.currentValue = id
  }
  result = runFixture(input)
  assert.equal(result.status, 'completed')
  assert.deepEqual(result.sent.map(frame => frame.method), ['initialize', 'session/new', 'session/prompt'])
})

test('a saved user choice cannot stand in for independent provider selection evidence', () => {
  for (const field of ['model', 'variant']) {
    const input = fresh()
    input.evidence[field].source = 'fixture:user-selection'
    const result = runFixture(input)
    assertBlocked(result)
    assert.deepEqual(result.missing, [field])
  }
})

test('every independent assumption is required before initialization', async t => {
  for (const key of ['officialCli', 'existingLogin', 'authMethod', 'creditOverages', 'cloudPayg',
    'model', 'variant', 'noFallback', 'zeroExtraBilling', 'hardStop', 'readOnly']) {
    await t.test(key, () => {
      const input = fresh()
      delete input.evidence[key]
      const result = runFixture(input)
      assertBlocked(result)
      assert.ok(result.missing.includes(key))
    })
  }
})

test('untrusted provenance, unpinned settings and ambiguous billing fail closed', async t => {
  const cases = [
    ['officialCli', false],
    ['existingLogin', false],
    ['authMethod', 'vertex'],
    ['creditOverages', 'ask'],
    ['cloudPayg', true],
    ['model', 'auto'],
    ['variant', 'auto'],
    ['noFallback', false],
    ['zeroExtraBilling', '0'],
    ['zeroExtraBilling', false],
    ['zeroExtraBilling', 1],
    ['hardStop', false],
    ['readOnly', false],
  ]
  for (const [field, value] of cases) {
    await t.test(field + ' = ' + JSON.stringify(value), () => {
      const input = fresh()
      input.evidence[field].value = value
      assertBlocked(runFixture(input))
    })
  }
  const input = fresh()
  input.evidence.zeroExtraBilling.source = ''
  assertBlocked(runFixture(input))
})

test('one negotiated session yields one read-only synthetic prompt and its exact response', () => {
  const input = fresh()
  const result = runFixture(input)
  assert.equal(result.status, 'completed')
  assert.equal(result.remote, 'end_turn')
  assert.equal(result.text, 'ACK')
  assert.deepEqual(result.sent.map(frame => frame.method), ['initialize', 'session/new', 'session/prompt'])
  const [init, session, prompt] = result.sent
  assert.deepEqual(result.sent.map(frame => frame.id), [1, 2, 3])
  assert.equal(init.params.protocolVersion, 1)
  const caps = init.params.clientCapabilities
  assert.ok(caps.terminal === false || caps.terminal === undefined)
  assert.ok(!caps.fs?.readTextFile && !caps.fs?.writeTextFile)
  assert.deepEqual(session.params.mcpServers, [])
  assert.deepEqual(prompt.params, {
    sessionId: 'fixture-session',
    prompt: [{ type: 'text', text: SYNTHETIC_PROMPT }],
  })
})

test('only a whole-turn provider policy for the selected model and tier qualifies', async t => {
  const cases = {
    'legacy boolean assertion': { value: true },
    'interactive account, model and credits confirmed': { source: 'fixture:interactive-cli' },
    'ACP selection read back': { source: 'fixture:session-config-options' },
    'CLI pre-invocation hook': { source: 'fixture:pre-invocation-hook' },
    'ACP change monitored': { source: 'fixture:config-option-update' },
    'provider policy covers only startup': { scope: 'startup' },
    'provider policy covers another model': { model: 'fixture-other' },
    'provider policy covers another tier': { variant: 'fixture-low' },
  }
  for (const [label, change] of Object.entries(cases)) {
    await t.test(label, () => {
      const input = fresh()
      Object.assign(input.evidence.noFallback, change)
      const result = runFixture(input)
      assertBlocked(result)
      assert.deepEqual(result.missing, ['noFallback'])
    })
  }
})

test('a change notification discards partial text without inferring the cloud outcome', async t => {
  for (const stopReason of ['cancelled', 'end_turn']) {
    await t.test(stopReason, () => {
      const input = fresh()
      const options = structuredClone(input.frames[1].result.configOptions)
      options[0].options.push({ name: 'Alternate', value: 'fixture-other' })
      options[0].currentValue = 'fixture-other'
      input.frames[2].params.update.content.text = 'A'
      beforeReply(input, 3,
        update('fixture-session', { sessionUpdate: 'config_option_update', configOptions: options }),
        update('fixture-session', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CK' } }),
      )
      input.frames.at(-1).result.stopReason = stopReason
      const result = runFixture(input)
      assertStopped(result, 1)
      assert.equal(result.reason, 'session_config_update')
      assert.equal(requests(result, 'session/cancel').length, 1)
      assert.equal(result.remote, stopReason === 'cancelled' ? 'cancel_acknowledged' : 'unknown')
    })
  }
})

test('no login or extra setup is attempted in response to a negotiation failure', () => {
  for (const id of [1, 2]) {
    const input = fresh()
    const i = input.frames.findIndex(frame => isResponse(frame, id))
    input.frames[i] = { jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required' } }
    const result = runFixture(input)
    assertStopped(result, 0)
    assert.equal(requests(result, 'authenticate').length, 0)
  }
})

test('a wrong request ID or a duplicate response cannot advance an ACP handshake', () => {
  const wrong = fresh()
  wrong.frames.find(frame => isResponse(frame, 1)).id = 17
  assertStopped(runFixture(wrong), 0)
  const duplicate = fresh()
  beforeReply(duplicate, 2, structuredClone(duplicate.frames.find(frame => isResponse(frame, 1))))
  assertStopped(runFixture(duplicate), 0)
})

test('session metadata must agree with the model and reasoning tier before sending a prompt', async t => {
  const mutations = {
    'missing config': session => { delete session.configOptions },
    'missing reasoning tier': session => { session.configOptions.pop() },
    'unexpected model': session => { session.configOptions[0].currentValue = 'fixture-other' },
    'unexpected tier': session => { session.configOptions[1].currentValue = 'fixture-other-tier' },
    'absent active choice': session => { session.configOptions[0].options = [] },
    'ambiguous model category': session => { session.configOptions.push(structuredClone(session.configOptions[0])) },
    'blank session identity': session => { session.sessionId = ' ' },
    'competing legacy selection': session => { session.models = { currentModelId: 'other', availableModels: [] } },
  }
  for (const [label, change] of Object.entries(mutations)) {
    await t.test(label, () => {
      const input = fresh()
      change(input.frames.find(frame => isResponse(frame, 2)).result)
      const result = runFixture(input)
      assertStopped(result, 0)
      assert.equal(result.remote, 'not_started')
    })
  }
})

test('unsupported protocol does not open a session and a split matching reply remains one prompt', () => {
  const invalid = fresh()
  invalid.frames.find(frame => isResponse(frame, 1)).result.protocolVersion = 2
  const stopped = runFixture(invalid)
  assertStopped(stopped, 0)
  assert.equal(requests(stopped, 'session/new').length, 0)
  const unexpectedAgent = fresh()
  unexpectedAgent.frames.find(frame => isResponse(frame, 1)).result.agentInfo = { name: 'another agent', version: '1' }
  const wrongIdentity = runFixture(unexpectedAgent)
  assertStopped(wrongIdentity, 0)
  assert.equal(requests(wrongIdentity, 'session/new').length, 0)

  const input = fresh()
  const i = input.frames.findIndex(frame => frame.params?.update?.sessionUpdate === 'agent_message_chunk')
  input.frames.splice(i, 1, ...['A', 'CK'].map(text =>
    update('fixture-session', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })))
  const result = runFixture(input)
  assert.equal(result.text, 'ACK')
  assert.equal(result.status, 'completed')
  assert.equal(requests(result, 'session/prompt').length, 1)
})

test('an update for another session cannot contaminate the synthetic response', () => {
  const input = fresh()
  beforeReply(input, 3, update('other-session', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACK' } }))
  assertStopped(runFixture(input), 1)
})

test('active-turn tool requests are refused and never produce granted permission or tool data', async t => {
  const sampleSession = { sessionId: 'fixture-session' }
  const tools = [
    ['session/request_permission', { ...sampleSession, toolCall: { toolCallId: 'sim-t', title: 'Edit', kind: 'edit' },
      options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }] }],
    ['fs/read_text_file', { ...sampleSession, path: '/fixture/example' }],
    ['fs/write_text_file', { ...sampleSession, path: '/fixture/example', content: 'fixture' }],
    ['terminal/create', { ...sampleSession, command: 'fixture-command' }],
  ]
  for (const [method, params] of tools) {
    await t.test(method, () => {
      const input = fresh()
      beforeReply(input, 3, { jsonrpc: '2.0', id: 'tool-1', method, params })
      const result = runFixture(input)
      assertStopped(result, 1)
      const denials = result.sent.filter(frame => frame.id === 'tool-1')
      assert.equal(denials.length, 1)
      assert.ok(denials[0].error || denials[0].result?.outcome?.outcome === 'cancelled')
    })
  }
})

test('agent-side tool-call updates and non-text content cannot satisfy a read-only response', () => {
  const inputs = [
    { sessionUpdate: 'tool_call', toolCallId: 'sim', title: 'Read project', kind: 'read', status: 'pending' },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'resource_link', name: 'sim', uri: 'file:///fixture/example' } },
    { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: 'other-model' }] },
  ]
  for (const details of inputs) {
    const input = fresh()
    beforeReply(input, 3, update('fixture-session', details))
    assertStopped(runFixture(input), 1)
  }
})

test('a local stop ends processing immediately even when a valid reply follows', async t => {
  for (const control of ['timeout', 'cancel', 'eof', 'quota', 'fallback']) {
    await t.test(control, () => {
      const input = fresh()
      beforeReply(input, 3, { control })
      const result = runFixture(input)
      assertStopped(result, 1)
      const stops = requests(result, 'session/cancel')
      assert.equal(stops.length, control === 'eof' ? 0 : 1)
      if (stops.length) {
        assert.equal(stops[0].params.sessionId, 'fixture-session')
        assert.ok(!Object.hasOwn(stops[0], 'id'), 'ACP cancellation is a notification')
      }
      assert.equal(result.remote, 'unknown', 'Client-side stopping cannot certify remote stopping or billing')
    })
  }
})

test('only an unambiguous cancellation result for the outstanding prompt confirms the synthetic stop', () => {
  const ack = { jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } }
  for (const [response, expectedRemote] of [
    [ack, 'cancel_acknowledged'],
    [{ ...ack, id: 12 }, 'unknown'],
    [{ ...ack, result: { stopReason: 'end_turn' } }, 'unknown'],
    [{ ...ack, result: { stopReason: 'cancelled', _meta: { unknown: true } } }, 'unknown'],
    [{ ...ack, error: { code: -1, message: 'ambiguous' } }, 'unknown'],
  ]) {
    const input = fresh()
    beforeReply(input, 3, { control: 'cancel' }, response)
    const result = runFixture(input)
    assertStopped(result, 1)
    assert.equal(result.remote, expectedRemote)
  }
})

test('late updates after cancellation remain unpublished and cannot confirm the wrong session', () => {
  const ack = { jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } }
  for (const [session, expected] of [['fixture-session', 'cancel_acknowledged'], ['other-session', 'unknown']]) {
    const input = fresh()
    beforeReply(input, 3, { control: 'cancel' }, update(session, {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late simulated content' },
    }), ack)
    const result = runFixture(input)
    assertStopped(result, 1)
    assert.equal(result.remote, expected)
    assert.ok(!JSON.stringify(result).includes('late simulated content'))
  }
  const spontaneous = fresh()
  spontaneous.frames.find(frame => isResponse(frame, 3)).result.stopReason = 'cancelled'
  const stopped = runFixture(spontaneous)
  assertStopped(stopped, 1)
  assert.equal(stopped.remote, 'cancel_acknowledged')
  assert.equal(requests(stopped, 'session/cancel').length, 0)
})

test('opaque extension data cannot silently qualify a model route or billed completion', () => {
  for (const mutate of [
    input => { input.frames.find(frame => isResponse(frame, 2)).result._meta = { modelRoute: 'unspecified' } },
    input => { input.frames.find(frame => isResponse(frame, 3)).result._meta = { billing: 'unspecified' } },
    input => { input.frames.find(frame => frame.params?.update).params.update._meta = { route: 'unspecified' } },
  ]) {
    const input = fresh()
    mutate(input)
    const result = runFixture(input)
    assert.equal(result.status, 'stopped')
    assert.equal(result.text, '')
    assert.ok(requests(result, 'session/prompt').length <= 1)
  }
})

test('a failed or truncated turn cannot publish a successful response or silently retry', () => {
  const incomplete = fresh()
  incomplete.frames = incomplete.frames.filter(frame => !isResponse(frame, 3))
  assertStopped(runFixture(incomplete), 1)
  const quota = fresh()
  const i = quota.frames.findIndex(frame => isResponse(frame, 3))
  quota.frames[i] = { jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'Quota exhausted' } }
  assertStopped(runFixture(quota), 1)
  const limit = fresh()
  limit.frames.find(frame => isResponse(frame, 3)).result.stopReason = 'max_tokens'
  assertStopped(runFixture(limit), 1)
})

test('arbitrary or absent text cannot masquerade as the exact synthetic acknowledgement', () => {
  const unexpected = fresh()
  const chunk = unexpected.frames.find(frame => frame.params?.update?.sessionUpdate === 'agent_message_chunk')
  chunk.params.update.content.text = 'not the expected echo'
  assertStopped(runFixture(unexpected), 1)
  const empty = fresh()
  empty.frames = empty.frames.filter(frame => frame.params?.update?.sessionUpdate !== 'agent_message_chunk')
  assertStopped(runFixture(empty), 1)
})

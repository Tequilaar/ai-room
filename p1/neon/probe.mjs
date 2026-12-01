/**
 * Replay a finite, synthetic ACP transcript in memory. There is deliberately no
 * executable, transport, authenticator, clock, file access or outbound callback.
 * The evidence below is fictional. An ACP model menu alone cannot establish
 * account identity, price, absence of fallback, a provider stop or tool isolation.
 */
export const SYNTHETIC_PROMPT = 'Reply with ACK only. This is a read-only synthetic test. Do not use tools.'
const expectedReply = 'ACK'
const required = Object.freeze({
  officialCli: true,
  existingLogin: true,
  authMethod: 'personal_oauth',
  creditOverages: 'never',
  cloudPayg: false,
  noFallback: 'reject_before_alternate_execution',
  zeroExtraBilling: 0,
  hardStop: true,
  readOnly: true,
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const only = (value, fields) => isObject(value) && Object.keys(value).every((key) => fields.includes(key))
const isId = (value) =>
  Number.isSafeInteger(value) || (typeof value === 'string' && value.length > 0 && value.length <= 128)
const rpc = (method, params) => ({ jsonrpc: '2.0', method, params })
const request = (id, method, params) => ({ ...rpc(method, params), id })

// The caller supplies its saved user choice separately from provider evidence.
// Never infer a first selection from the fixture, a picker or the session reply.
function isExplicitSelection(selection) {
  const concreteId = value =>
    typeof value === 'string' && value.trim() === value && value.length > 0 &&
    !['auto', 'automatic', 'default', '*'].includes(value.toLowerCase())
  return only(selection, ['model', 'variant']) && concreteId(selection.model) && concreteId(selection.variant)
}

function missingEvidence(evidence, selection) {
  const expected = { ...required, model: selection.model, variant: selection.variant }
  return Object.entries(expected)
    .filter(([name, value]) => {
      const item = evidence?.[name]
      if (name === 'model' && item?.source !== 'fixture:provider-model-pin') return true
      if (name === 'variant' && item?.source !== 'fixture:provider-variant-pin') return true
      // Only a fictional provider policy covers alternate routing during the
      // whole turn. A picker, PreInvocation hook or ACP update has narrower scope.
      if (name === 'noFallback' && (
        item?.source !== 'fixture:provider-fallback-policy' ||
        item?.scope !== 'whole_prompt_turn' ||
        item?.model !== selection.model ||
        item?.variant !== selection.variant
      )) return true
      return (
        !isObject(item) ||
        item.value !== value ||
        typeof item.source !== 'string' ||
        !/^fixture:[a-z0-9][a-z0-9-]*$/.test(item.source)
      )
    })
    .map(([name]) => name)
}

// These ids and option layouts describe this fixture only. Other layouts need
// explicit review. Do not select defaults, issue a model change, or guess a tier.
function matchesConfig(options, id, category, expected) {
  if (!Array.isArray(options)) return false
  const choices = options.filter((option) => option?.id === id || option?.category === category)
  if (choices.length !== 1) return false
  const [option] = choices
  return (
    only(option, ['id', 'category', 'type', 'name', 'description', 'currentValue', 'options']) &&
    option.id === id &&
    option.category === category &&
    option.type === 'select' &&
    option.currentValue === expected &&
    Array.isArray(option.options) &&
    option.options.every((entry) => only(entry, ['name', 'value', 'description'])) &&
    option.options.filter((entry) => entry?.value === expected).length === 1
  )
}

function matchesSessionSelection(result, selection) {
  return (
    only(result, ['sessionId', 'configOptions']) &&
    result.configOptions?.length === 2 &&
    matchesConfig(result.configOptions, 'model', 'model', selection.model) &&
    matchesConfig(result.configOptions, 'reasoning', 'thought_level', selection.variant)
  )
}

// Advertising optional server features does not enable them on the client.
function knownAgentCapabilities(caps) {
  const flags = (obj, keys) => only(obj, keys) && Object.values(obj).every((v) => typeof v === 'boolean')
  return only(caps, ['loadSession', 'promptCapabilities', 'mcpCapabilities']) &&
    (caps.loadSession === undefined || typeof caps.loadSession === 'boolean') &&
    (caps.promptCapabilities === undefined || flags(caps.promptCapabilities, ['image', 'audio', 'embeddedContext'])) &&
    (caps.mcpCapabilities === undefined || flags(caps.mcpCapabilities, ['http', 'sse']))
}

function denyPeerRequest(message) {
  const envelope = { jsonrpc: '2.0', id: message.id }
  if (message.method === 'session/request_permission') {
    return { ...envelope, result: { outcome: { outcome: 'cancelled' } } }
  }
  return { ...envelope, error: { code: -32601, message: 'Client method disabled in this probe' } }
}

function cancelledReply(frame, pendingId) {
  return (
    only(frame, ['jsonrpc', 'id', 'result']) &&
    frame.jsonrpc === '2.0' &&
    frame.id === pendingId &&
    only(frame.result, ['stopReason']) &&
    frame.result.stopReason === 'cancelled'
  )
}

function drainCancellation(frames, from, pendingId, sessionId) {
  // Only previously delivered notifications for this session can be in flight.
  // Do not publish, dispatch or execute them while looking for the terminal reply.
  for (let i = from; i < Math.min(frames.length, 64); i++) {
    const frame = frames[i]
    if (cancelledReply(frame, pendingId)) return true
    if (
      !only(frame, ['jsonrpc', 'method', 'params']) ||
      frame.jsonrpc !== '2.0' ||
      frame.method !== 'session/update' ||
      frame.params?.sessionId !== sessionId
    )
      return false
  }
  return false
}

/** 'remote' tracks the synthetic ACP peer's reply, never cloud routing, compute or billing. */
export function runFixture(input) {
  const { selection, evidence, frames } = isObject(input) ? input : {}
  const selected = isExplicitSelection(selection)
  const missing = selected ? missingEvidence(evidence, selection) : ['selection']
  const result = {
    status: 'blocked',
    reason: selected ? 'insufficient_evidence' : 'selection_required',
    missing,
    sent: [],
    text: '',
    remote: 'not_started',
  }
  if (missing.length) return result
  if (!Array.isArray(frames)) return { ...result, reason: 'invalid_fixture' }

  const sent = result.sent
  sent.push(
    request(1, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'ai-room-fixture', version: '1' },
    })
  )
  let pendingId = 1
  let sessionId
  let reply = ''
  let currentIndex = -1

  function stop(reason, { alreadyAnswered = false } = {}) {
    let remote = pendingId === 3 ? 'unknown' : 'not_started'
    if (pendingId === 3 && !alreadyAnswered && reason !== 'eof') {
      sent.push(rpc('session/cancel', { sessionId }))
      // Only observe a matching terminal reply already supplied in the transcript.
      // Never resume the turn or interpret an acknowledgement as a billing receipt.
      if (drainCancellation(frames, currentIndex + 1, pendingId, sessionId)) remote = 'cancel_acknowledged'
    }
    return { ...result, status: 'stopped', reason, remote }
  }

  for (const [index, frame] of frames.entries()) {
    currentIndex = index
    if (index >= 64) return stop('frame_limit')
    if (!isObject(frame)) return stop('invalid_frame')
    if (Object.hasOwn(frame, 'control')) {
      // These controls are injected by tests. They are not ACP protocol methods.
      const known = ['timeout', 'cancel', 'eof', 'quota', 'fallback']
      return stop(known.includes(frame.control) ? frame.control : 'invalid_control')
    }
    if (frame.jsonrpc !== '2.0') return stop('invalid_rpc_version')
    if (!only(frame, ['jsonrpc', 'id', 'method', 'params', 'result', 'error']))
      return stop('unknown_rpc_field')

    if (Object.hasOwn(frame, 'method')) {
      if (typeof frame.method !== 'string' || 'result' in frame || 'error' in frame)
        return stop('invalid_request')
      if (Object.hasOwn(frame, 'id')) {
        if (!isId(frame.id)) return stop('invalid_request_id')
        sent.push(denyPeerRequest(frame))
        return stop('peer_request_denied')
      }

      const { params } = frame
      if (frame.method !== 'session/update' || pendingId !== 3 || params?.sessionId !== sessionId) {
        return stop('unexpected_notification')
      }
      const update = params.update
      if (update?.sessionUpdate === 'config_option_update') return stop('session_config_update')
      if (
        !only(params, ['sessionId', 'update']) ||
        !only(update, ['sessionUpdate', 'content']) ||
        update.sessionUpdate !== 'agent_message_chunk' ||
        !only(update.content, ['type', 'text']) ||
        update.content.type !== 'text' ||
        typeof update.content.text !== 'string'
      )
        return stop('unexpected_update')
      // Consume only the synthetic marker, including when fragmented. Never log unexpected content.
      if (
        update.content.text.length > expectedReply.length - reply.length ||
        !expectedReply.startsWith(reply + update.content.text)
      )
        return stop('unexpected_text')
      reply += update.content.text
      continue
    }

    if (frame.id !== pendingId || 'params' in frame || Object.hasOwn(frame, 'result') === Object.hasOwn(frame, 'error'))
      return stop('unexpected_response')
    if ('error' in frame) return stop('rpc_error', { alreadyAnswered: true })
    if (!isObject(frame.result)) return stop('invalid_result')
    if (pendingId === 1) {
      if (
        !only(frame.result, ['protocolVersion', 'agentCapabilities', 'agentInfo', 'authMethods']) ||
        frame.result.protocolVersion !== 1 ||
        !knownAgentCapabilities(frame.result.agentCapabilities)
      )
        return stop('unsupported_protocol')
      if ('agentInfo' in frame.result && frame.result.agentInfo?.name !== 'Antigravity ACP Server')
        return stop('unexpected_agent')
      pendingId = 2
      sent.push(request(2, 'session/new', { cwd: '/synthetic/ai-room', mcpServers: [] }))
    } else if (pendingId === 2) {
      if (
        typeof frame.result.sessionId !== 'string' ||
        !frame.result.sessionId.trim() ||
        frame.result.sessionId.length > 128
      ) {
        return stop('invalid_session')
      }
      if (!matchesSessionSelection(frame.result, selection)) return stop('model_or_variant_unverified')
      sessionId = frame.result.sessionId
      pendingId = 3
      sent.push(
        request(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: SYNTHETIC_PROMPT }] })
      )
    } else {
      if (cancelledReply(frame, pendingId))
        return { ...result, status: 'stopped', reason: 'cancelled', remote: 'cancel_acknowledged' }
      if (
        !only(frame.result, ['stopReason']) ||
        frame.result.stopReason !== 'end_turn' ||
        reply !== expectedReply
      )
        return stop('incomplete_turn', { alreadyAnswered: true })
      return { ...result, status: 'completed', reason: 'synthetic_ack', text: reply, remote: 'end_turn' }
    }
  }
  return stop('eof')
}

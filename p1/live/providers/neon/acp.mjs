// ACP v1 stdio uses newline-delimited UTF-8 JSON-RPC. This module owns one
// exchange on a caller-owned duplex transport. It never creates a process,
// authenticates, reconnects or replays input. Only index.mjs is a live entry.
import { isAbsolute } from 'node:path'

const MAX_FRAME = 256 * 1024
const MAX_TEXT = 128 * 1024
const VERSION = '2.0'
const usedStreams = new WeakSet()
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const idString = value => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)
const concrete = value => idString(value) && !['default', 'auto', 'automatic', '*'].includes(value.toLowerCase())
export const concreteSelection = selection => object(selection) && concrete(selection.model) && concrete(selection.effort)

function configChoice(options, category, expected) {
  if (!Array.isArray(options)) return null
  const matching = options.filter(option => option?.category === category)
  if (matching.length !== 1) return null
  const [option] = matching
  if (option.type !== 'select' || !idString(option.id) || !Array.isArray(option.options)) return null
  // ACP allows either a flat list or one level of named option groups.
  const values = option.options.flatMap(choice => Array.isArray(choice?.options) ? choice.options : [choice])
  if (values.filter(choice => choice?.value === expected).length !== 1) return null
  return { id: option.id, selected: option.currentValue === expected }
}

// Returned text belongs exclusively to this session and its one outstanding prompt.
// On uncertain outcomes it is withheld; stopReason "cancelled" confirms only the ACP peer.
export function runAcpTurn({ readable, writable, cwd, selection, text, beforePrompt, timeoutMs = 10000, signal }) {
  const validText = value => typeof value === 'string' && value.trim().length && Buffer.byteLength(value) <= MAX_TEXT
  if (typeof readable?.on !== 'function' || typeof readable?.off !== 'function' ||
      typeof writable?.write !== 'function' || typeof writable?.on !== 'function' ||
      typeof writable?.off !== 'function' || (signal && (typeof signal.addEventListener !== 'function' ||
        typeof signal.removeEventListener !== 'function')) ||
      !concreteSelection(selection) || (beforePrompt ? typeof beforePrompt !== 'function' || text !== undefined : !validText(text)) ||
      typeof cwd !== 'string' || !isAbsolute(cwd) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000)
    return Promise.resolve({ status: 'not_sent', reason: 'invalid_parameters', sessionId: null, text: '' })
  if (usedStreams.has(readable) || usedStreams.has(writable))
    return Promise.resolve({ status: 'not_sent', reason: 'transport_already_claimed', sessionId: null, text: '' })
  usedStreams.add(readable)
  usedStreams.add(writable)
  const chosen = { model: selection.model, effort: selection.effort }
  return new Promise(resolve => {
    let pending = 0
    let stage = 'initialize'
    let sessionId = null
    let fragments = []
    let bufferedBytes = 0
    let output = ''
    let outputBytes = 0
    let sessionSelection = null
    let sent = false
    let finished = false
    let stopping = null
    let timer
    const changes = new Set()

    function finish(status, reason) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      readable.off('data', onData).off('end', disconnect).off('close', disconnect).off('error', disconnect)
      writable.off('error', disconnect).off('close', disconnect).off('finish', disconnect)
      signal?.removeEventListener('abort', abort)
      resolve({ status, reason, sessionId, sessionSelection, responseModel: null, responseEffort: null,
        initialized: pending >= 2, promptSubmitted: sent,
        text: status === 'completed' ? output : '' })
    }
    function write(frame) {
      try {
        writable.write(JSON.stringify({ jsonrpc: VERSION, ...frame }) + '\n')
      } catch {
        disconnect()
      }
    }
    function request(method, params) {
      if (finished) return
      stage = method
      pending += 1
      // Mark before writing: partial writes, even those that throw, can reach a peer.
      if (method === 'session/prompt') sent = true
      write({ id: pending, method, params })
    }
    function disconnect() {
      finish(sent ? 'unknown_submission' : 'not_sent', stopping || 'transport_disconnected')
    }
    function stop(reason) {
      if (finished || stopping) return
      if (!sent) return finish('not_sent', reason)
      stopping = reason
      clearTimeout(timer)
      timer = setTimeout(() => finish('unknown_submission', reason), Math.min(timeoutMs, 250))
      write({ method: 'session/cancel', params: { sessionId } })
    }
    function abort() { stop('cancelled_locally') }

    function prepare(configOptions) {
      for (const [category, expected] of [['model', chosen.model], ['thought_level', chosen.effort]]) {
        const option = configChoice(configOptions, category, expected)
        if (!option) return stop('selection_unavailable')
        if (!option.selected) {
          if (changes.has(category)) return stop('selection_not_applied')
          changes.add(category)
          return request('session/set_config_option', { sessionId, configId: option.id, value: expected })
        }
      }
      sessionSelection = { ...chosen, source: 'acp_session_config_before_prompt' }
      if (!beforePrompt) return request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
      stage = 'awaiting_dispatch'
      Promise.resolve().then(() => beforePrompt({ sessionId, sessionSelection })).then(value => {
        if (finished || stage !== 'awaiting_dispatch') return
        if (!validText(value)) return stop('no_dispatch_permission')
        request('session/prompt', {sessionId,prompt:[{type:'text',text:value}]})
      },() => stop('no_dispatch_permission'))
    }

    function receive(frame) {
      if (!object(frame) || frame.jsonrpc !== VERSION) return stop('invalid_frame')
      if (Object.hasOwn(frame, 'method')) {
        if (typeof frame.method !== 'string' || 'result' in frame || 'error' in frame) return stop('invalid_frame')
        if (Object.hasOwn(frame, 'id')) {
          if (!Number.isSafeInteger(frame.id) && !idString(frame.id)) return stop('invalid_frame')
          if (frame.method === 'session/request_permission') {
            write({ id: frame.id, result: { outcome: { outcome: 'cancelled' } } })
          } else {
            write({ id: frame.id, error: { code: -32601, message: 'Client capability disabled' } })
          }
          return stop('peer_request_denied')
        }
        if (stopping) return
        if (frame.method !== 'session/update' || !sessionId || frame.params?.sessionId !== sessionId)
          return stop('uncorrelated_update')
        const update = frame.params.update
        if (['available_commands_update','session_info_update'].includes(update?.sessionUpdate)) return
        if (update?.sessionUpdate === 'config_option_update') {
          if (stage === 'session/set_config_option') return // the matching full response is checked
          return stop('configuration_changed')
        }
        if (!sent || update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text' ||
            typeof update.content.text !== 'string') return stop('unexpected_update')
        outputBytes += Buffer.byteLength(update.content.text)
        if (outputBytes > MAX_TEXT) return stop('response_too_large')
        output += update.content.text
        return
      }
      if (!Number.isSafeInteger(frame.id) || frame.id < 1 || 'params' in frame ||
          Object.hasOwn(frame, 'result') === Object.hasOwn(frame, 'error')) return stop('invalid_response')
      if (frame.id < pending) return // a duplicated prior reply cannot advance the current exchange
      if (frame.id !== pending) return stop('uncorrelated_response')
      if (stage === 'awaiting_dispatch') return // duplicates cannot issue a second capability
      if (stopping) {
        if (frame.result?.stopReason === 'cancelled') return finish('stopped', stopping + ':acp_cancelled')
        return finish('unknown_submission', stopping)
      }
      if ('error' in frame)
        return finish(sent ? 'stopped' : 'not_sent', frame.error?.code === -32000 ? 'authentication_required' : 'rpc_error')
      const result = frame.result
      if (!object(result)) return stop('invalid_response')
      if (stage === 'initialize') {
        if (result.protocolVersion !== 1 || !object(result.agentCapabilities) ||
            (result.agentInfo && result.agentInfo.name !== 'Antigravity ACP Server'))
          return stop('unsupported_protocol')
        return request('session/new', { cwd, mcpServers: [] })
      }
      if (stage === 'session/new') {
        if (!idString(result.sessionId)) return stop('invalid_session')
        sessionId = result.sessionId
        return prepare(result.configOptions)
      }
      if (stage === 'session/set_config_option') return prepare(result.configOptions)
      if (result.stopReason === 'end_turn' && output) return finish('completed', 'end_turn')
      if (result.stopReason === 'cancelled') return finish('stopped', 'acp_cancelled')
      return finish('stopped', 'incomplete_turn')
    }
    function onData(chunk) {
      if (finished) return
      // Node's byte streams can split UTF-8 at any byte boundary.
      if (typeof chunk !== 'string' && !ArrayBuffer.isView(chunk)) return stop('invalid_transport_bytes')
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      let cursor = 0
      while (cursor < bytes.length && !finished) {
        const newline = bytes.indexOf(10, cursor)
        const end = newline === -1 ? bytes.length : newline
        const part = bytes.subarray(cursor,end)
        if (bufferedBytes + part.length > MAX_FRAME) {
          stop('frame_too_large')
          return disconnect()
        }
        if (part.length) fragments.push(part)
        bufferedBytes += part.length
        if (newline === -1) return
        const line = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments,bufferedBytes)
        fragments = []
        bufferedBytes = 0
        cursor = newline + 1
        try {
          receive(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)))
        } catch { stop('invalid_json'); return }
      }
    }
    readable.on('end',disconnect).on('close',disconnect).on('error',disconnect)
    writable.on('close',disconnect).on('error',disconnect).on('finish',disconnect)
    signal?.addEventListener('abort',abort,{ once:true })
    timer=setTimeout(() => stop('timeout'),timeoutMs)
    if (signal?.aborted) return abort()
    if (readable.destroyed || readable.readableEnded || writable.destroyed || writable.writableEnded) return disconnect()
    readable.on('data',onData)
    request('initialize', { protocolVersion: 1, clientInfo: { name: 'AI Room', version: '1' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })
  })
}

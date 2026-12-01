import { TextDecoder } from 'node:util'
import { readSystemInit, readUsageReport } from './signals.mjs'

const maxFrameBytes = 1024 * 1024
const maxReportBytes = 4 * maxFrameBytes

// Attach to an exclusive *output copy* for one already-authorised native /usage.
// The owner starts (and stops) its CLI and verifies the command before submitting it.
// This module has no stdin handle. It can neither dispatch a prompt nor approve a control request.
export function inspectUsageOutput(output, { sessionId, inputUuid, model, signal, timeoutMs = 8000 } = {}) {
  if (![sessionId, inputUuid, model].every(value => typeof value === 'string' && value.trim())) {
    throw new TypeError('An independently bound session, input UUID and model are required')
  }
  if (!output || typeof output.on !== 'function' || typeof output.off !== 'function') {
    throw new TypeError('Expected a Node readable carrying native stream-json bytes')
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new RangeError('Invalid observation deadline')

  return new Promise(resolve => {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let lineBuffer = Buffer.alloc(maxFrameBytes)
    let pendingBytes = 0
    let totalBytes = 0
    let startup = null
    let usage = null
    let finished = false
    const timer = setTimeout(() => finish('unknown','observation_timed_out'), timeoutMs)

    function finish(state, reason) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      output.off('data', onData)
      output.off('end', onEnd)
      output.off('close', onEnd)
      output.off('error', onError)
      signal?.removeEventListener('abort', onAbort)
      lineBuffer = null
      resolve({ state, reason, startup, usage, freshness: null, dispatchAllowed: false })
    }

    function acceptFrame(frame) {
      if (frame?.type === 'control_request') return finish('blocked','input_or_approval_requested')
      if (frame?.session_id !== sessionId || frame.agent_id || frame.parent_tool_use_id) return finish('unknown','unbound_frame')
      if (frame.type === 'system' && frame.subtype === 'init') {
        if (startup) return finish('unknown','session_reinitialized')
        startup = readSystemInit(frame,sessionId)
        if (!startup || frame.model !== model) return finish('blocked','unverified_version_or_model')
        if (startup.fastMode !== 'off' || startup.toolsEmpty !== true || startup.mcpEmpty !== true || startup.apiKeySource !== 'none') {
          return finish('blocked','session_controls_unconfirmed')
        }
        return
      }
      if (!startup) return finish('unknown','missing_init')
      if (frame.type === 'system') {
        if (frame.subtype === 'status') return
        return finish('blocked','unexpected_session_event')
      }
      if (frame.type === 'assistant') {
        if (usage) return finish('unknown','multiple_usage_responses')
        usage = readUsageReport(frame,{sessionId,inputUuid})
        if (!usage.eligibleAccountReport) return finish('unknown','missing_bound_usage_report')
        if (usage.creditsEnabled === true) return finish('blocked','usage_credits_enabled')
        return
      }
      if (frame.type !== 'result') return finish('unknown','unexpected_frame')
      if (!usage || frame.user_message_uuid !== inputUuid ||
          (frame.user_message_uuids !== undefined && (!Array.isArray(frame.user_message_uuids) ||
            frame.user_message_uuids.length !== 1 || frame.user_message_uuids[0] !== inputUuid))) {
        return finish('unknown','result_not_bound')
      }
      if (frame.subtype !== 'success' || frame.is_error !== false) return finish('blocked','usage_command_failed')
      if ((frame.terminal_reason && frame.terminal_reason !== 'completed') ||
          (frame.fast_mode_state && frame.fast_mode_state !== 'off') || frame.deferred_tool_use ||
          (frame.queued_turn_count !== undefined && frame.queued_turn_count !== 0) ||
          (frame.origin && frame.origin.kind !== 'human') || frame.resume_reason) {
        return finish('blocked','unexpected_result_state')
      }
      if (usage.creditsEnabled !== false || usage.meterCount === null) return finish('unknown','usage_fields_missing')
      finish('observed','account_usage_report_received')
    }

    function onData(chunk) {
      if (!(chunk instanceof Uint8Array)) return finish('unknown','expected_bytes')
      totalBytes += chunk.byteLength
      if (totalBytes > maxReportBytes) return finish('unknown','report_too_large')
      const bytes = Buffer.from(chunk.buffer,chunk.byteOffset,chunk.byteLength)
      let start = 0
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10,start)) {
        const length = pendingBytes + end - start
        if (length > maxFrameBytes) return finish('unknown','frame_too_large')
        try {
          bytes.copy(lineBuffer,pendingBytes,start,end)
          const line = decoder.decode(lineBuffer.subarray(0,length)).trim()
          pendingBytes = 0
          if (line) acceptFrame(JSON.parse(line))
        } catch {
          return finish('unknown','malformed_native_frame')
        }
        if (finished) return
        start = end + 1
      }
      if (pendingBytes + bytes.length - start > maxFrameBytes) return finish('unknown','frame_too_large')
      pendingBytes += bytes.copy(lineBuffer,pendingBytes,start)
    }

    function onEnd() { finish('unknown',pendingBytes ? 'truncated_frame' : 'stream_ended_before_result') }
    function onError() { finish('unknown','stream_error') }
    function onAbort() { finish('unknown','observation_aborted') }
    if (signal?.aborted) return onAbort()
    if (output.readableEnded || output.destroyed) return onEnd()
    output.on('error',onError)
    output.on('end',onEnd)
    output.on('close',onEnd)
    signal?.addEventListener('abort',onAbort,{once:true})
    output.on('data',onData)
  })
}

// These collectors consume native *observations*. Neither a parsed value nor an SDK
// packet supplied by a caller creates a live session or an authorisation to send.

export function readFastPanel({ complete, lines } = {}) {
  if (complete !== true || !Array.isArray(lines)) return null
  const states = new Set()
  for (const line of lines) {
    if (typeof line !== 'string') return null
    const match = /^\s*fast mode\s*(?:is\s+|:\s*)(off|on|cooldown)\s*[.!]?\s*$/i.exec(line)
    if (match) states.add(match[1].toLowerCase())
  }
  return states.size === 1 ? [...states][0] : null
}

// Skip list rows explicitly marked inactive and require a positive active login label.
// A raw plan label or firstParty on its own also occurs without confirming the payment path.
export function readStatusAuth({ complete, lines } = {}) {
  if (complete !== true || !Array.isArray(lines) || !lines.every(line => typeof line === 'string')) return null
  const active = lines.filter(line => !/\b(?:inactive|not in use|not used)\b/i.test(line))
  if (active.some(line => /^\s*Login\s*:\s*(?:expired\b|.*\bmay have ended\b|.*\bany day now\b)/i.test(line) ||
      /^\s*Profile\s*:/i.test(line))) return null
  const method = active.filter(line => /^\s*(?:(?:active )?login method|authentication method)\s*:/i.test(line))
  if (method.length !== 1) return null
  for (const line of active) {
    if (/^\s*(?:API provider|provider)\s*:/i.test(line) &&
        !/:\s*(?:firstParty|Anthropic first.party)\s*$/i.test(line)) return null
    if (/^\s*(?:API key(?: source)?|auth token)\s*:/i.test(line) && !/:\s*none\s*$/i.test(line)) return null
  }
  if (/^\s*(?:active )?login method\s*:\s*Claude Max\s*$/i.test(method[0])) return 'personal_subscription'
  if (/^\s*(?:(?:active )?login method|authentication method)\s*:\s*claude\.ai\s*$/i.test(method[0]) &&
      active.some(line => /^\s*(?:plan|subscription(?: type)?)\s*:\s*(?:Claude )?Max\s*$/i.test(line))) return 'personal_subscription'
  return null
}

export function readSystemInit(frame, sessionId) {
  if (!sessionId || frame?.type !== 'system' || frame.subtype !== 'init' || frame.session_id !== sessionId ||
      frame.claude_code_version !== '2.1.317') return null
  return {
    fastMode: ['off','cooldown','on'].includes(frame.fast_mode_state) ? frame.fast_mode_state : null,
    toolsEmpty: Array.isArray(frame.tools) ? frame.tools.length === 0 : null,
    mcpEmpty: Array.isArray(frame.mcp_servers) ? frame.mcp_servers.length === 0 : null,
    apiKeySource: ['ANTHROPIC_API_KEY','apiKeyHelper','/login managed key','none'].includes(frame.apiKeySource)
      ? frame.apiKeySource : null,
  }
}

export function readUsagePanel({ complete, lines } = {}) {
  const result = { view: 'unknown', planWindowSeen: false, creditsRow: 'unknown' }
  if (complete !== true || !Array.isArray(lines) || !lines.every(line => typeof line === 'string')) return result
  const screen = lines.join('\n')
  if (/showing last[- ]known usage|last[- ]known usage|\bas of\b/i.test(screen)) return { ...result, view: 'cached' }
  if (/rate[- ]limited|error (?:loading|fetching)|(?:unable|failed) to (?:load|fetch)|couldn.t (?:load|fetch)|loading(?:…|\.{3})/i.test(screen)) {
    return { ...result, view: 'unavailable' }
  }
  // Only an account window with an actual meter counts. The local Session/Estimated cost block does not.
  const window = /(?:^|\n)\s*(?:current session|current week(?:\s*\([^\n]*\))?|five[- ]hour limit|weekly limit)\s*:?\s*[^\n]*?\d+(?:\.\d+)?%\s*used\b/im
  if (!window.test(screen)) return result
  result.planWindowSeen = true
  result.view = 'plan_windows_visible'
  result.creditsRow = 'not_seen'
  if (lines.some(line => /^\s*(?:usage credits|extra usage)\b/i.test(line))) {
    result.creditsRow = 'unclassified'
    if (/(?:^|\n)\s*(?:usage credits|extra usage)\s*:?\s*(?:unlimited|\d+(?:\.\d+)?%\s*used|[$€£]\s*\d+(?:[.,]\d+)?\s+spent)\b/i.test(screen)) {
      result.creditsRow = 'enabled'
    }
  }
  return result
}

// SDKAssistantMessage.usage_report is specific to an eligible claude.ai account.
// Only inspect the exact root session and /usage input that the collector registered.
export function readUsageReport(message, { sessionId, inputUuid } = {}) {
  const result = { eligibleAccountReport: false, creditsEnabled: null, meterCount: null }
  if (!sessionId || !inputUuid || message?.type !== 'assistant' || message.session_id !== sessionId ||
      message.parent_tool_use_id !== null || message.agent_id || message.user_message_uuid !== inputUuid ||
      message.error || message.aborted || !singleInput(message, inputUuid)) return result
  const report = message.usage_report
  if (!report || !Number.isFinite(report.session?.total_cost_usd) || report.session.total_cost_usd < 0 ||
      !Object.hasOwn(report, 'rate_limits')) return result
  const limits = report.rate_limits
  if (limits !== null && (typeof limits !== 'object' || Array.isArray(limits) ||
      !(Array.isArray(limits.limits) || limits.limits === null))) return result
  result.eligibleAccountReport = true
  if (typeof limits?.extra_usage?.is_enabled === 'boolean') result.creditsEnabled = limits.extra_usage.is_enabled
  if (Array.isArray(limits?.limits)) result.meterCount = limits.limits.length
  return result
}

function singleInput(frame, inputUuid) {
  return frame.user_message_uuids === undefined ||
    (Array.isArray(frame.user_message_uuids) && frame.user_message_uuids.length === 1 &&
      frame.user_message_uuids[0] === inputUuid)
}

// One operation, one native result, no tools. The caller must own the live transport
// and the input ID. This is a receipt reader; it cannot start or resume Claude.
export function createResultReader({ sessionId, inputUuid, model }) {
  if (![sessionId, inputUuid, model].every(value => typeof value === 'string' && value.trim())) {
    throw new TypeError('An exact session, input UUID and model are required')
  }
  let answerId = null
  const parts = new Map()
  let resultId = null
  let terminal = null

  function stop(state, reason) {
    terminal = { state, reason, text: null, model: null }
  }

  function push(frame) {
    if (terminal || frame?.session_id !== sessionId || frame.agent_id || frame.parent_tool_use_id) return
    if (frame.type === 'system') {
      if (['model_refusal_fallback', 'model_refusal_no_fallback', 'api_retry'].includes(frame.subtype)) {
        stop('blocked', 'provider_refusal_or_retry')
      }
      return
    }
    if (frame.type !== 'assistant' && frame.type !== 'result') return
    const sameBoundReply = frame.type === 'assistant' && !!answerId &&
      frame.message?.id === answerId && frame.user_message_uuid === undefined
    if ((!sameBoundReply && frame.user_message_uuid !== inputUuid) || !singleInput(frame, inputUuid)) {
      stop('unknown', 'input_binding_not_unique')
      return
    }
    if (typeof frame.uuid !== 'string' || !frame.uuid) return stop('unknown', 'frame_id_missing')
    if (frame.type === 'assistant') {
      const message = frame.message
      if (frame.error) return stop('blocked', 'provider_error')
      if (frame.aborted || frame.parent_tool_use_id !== null || !message?.id ||
          frame.supersedes?.length || frame.usage_report || frame.context_usage) return stop('unknown', 'incomplete_or_local_reply')
      if (typeof message.model !== 'string' || !message.model) return stop('unknown', 'model_missing')
      if (message.model !== model) return stop('blocked', 'response_model_changed')
      if (!Array.isArray(message.content)) return stop('unknown', 'missing_content')
      if (!message.content.every(block => ['text','thinking','redacted_thinking'].includes(block?.type))) {
        return stop('blocked', 'unexpected_content_or_tool')
      }
      const blocks = message.content.filter(block => block.type === 'text')
      if (!blocks.every(block => typeof block.text === 'string')) return stop('unknown', 'missing_text')
      if (message.stop_reason && !['end_turn','stop_sequence'].includes(message.stop_reason)) return stop('blocked', 'unexpected_stop_reason')
      const text = blocks.map(block => block.text).join('')
      if (answerId && answerId !== message.id) return stop('unknown', 'multiple_model_replies')
      if (parts.has(frame.uuid) && parts.get(frame.uuid) !== text) return stop('unknown', 'conflicting_reply')
      if (resultId && !parts.has(frame.uuid)) return stop('unknown', 'late_reply')
      answerId = message.id
      parts.set(frame.uuid, text)
      return
    }
    if (frame.subtype !== 'success' || frame.is_error !== false) return stop('blocked', 'unsuccessful_result')
    if (frame.origin && frame.origin.kind !== 'human' || frame.resume_reason ||
        (frame.queued_turn_count !== undefined && frame.queued_turn_count !== 0)) return stop('unknown', 'nonisolated_turn')
    if ((frame.terminal_reason && frame.terminal_reason !== 'completed') || frame.deferred_tool_use ||
        (frame.stop_reason && !['end_turn','stop_sequence'].includes(frame.stop_reason))) return stop('blocked','unexpected_stop_reason')
    if (!answerId || frame.num_turns !== 1 || !frame.result || frame.result !== [...parts.values()].join('')) return stop('unknown', 'result_not_matched')
    if (frame.fast_mode_state !== undefined && frame.fast_mode_state !== 'off') return stop('blocked', 'unexpected_speed')
    if (resultId && resultId !== frame.uuid) return stop('unknown', 'multiple_results')
    resultId = frame.uuid
  }

  function finish() {
    if (!terminal) {
      if (resultId) terminal = { state: 'completed', reason: 'matched_native_result', text: [...parts.values()].join(''), model }
      else stop('unknown', 'no_correlated_result')
    }
    return { ...terminal }
  }
  return { push, finish }
}

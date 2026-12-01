// Browser-safe, finite, in-memory examples. No transport, subprocess, clock, account or storage.
// Protocol inputs below are *excerpts*, not complete wire messages or a production parser.
// Claude fields: https://code.claude.com/docs/en/agent-sdk/typescript
// Codex fields: https://developers.openai.com/codex/app-server/
// "local" records and all admission proofs are invented test inputs, never provider messages.
export const scenarioNames = Object.freeze({
  current: '当前可验证的条件',
  synthetic_ok: '虚构担保齐备',
  paid_credits: '已有付费余额，自动充值关闭',
  explicit_selection_only: '仅有型号和档位选择',
  premium_route: '快速模式或储备模型',
  turn_limits: '档位上限或轮内触限',
  route_change: '服务端报告换模',
  retry: '供应商报告重试',
  quota: '订阅额度已耗尽',
  cancel_confirmed: '取消与对应轮次终态',
  disconnected: '派发后断线',
  reopen: '重开并核对未知结果',
})

const providers = {
  claude: { route: 'personal-claude-plan', id: 'fixture-claude-session' },
  codex: { route: 'personal-chatgpt-plan', id: 'fixture-codex-thread' },
}
const turn = 'fixture-original-turn'
const submit = { claude: '模拟提交一次 Claude 用户消息', codex: '模拟提交一次 turn/start' }
const checkNames = {
  officialClient: '官方客户端与获准的订阅使用方式',
  fundingRoute: '本轮仅使用当前个人订阅',
  refuseAccountSwitch: '禁止转用其他账号或计费路径',
  debitPurchasedCredits: '禁止消耗已有付费 credits',
  extraChargeLimit: '额外收费硬上限为零',
  stopAtQuota: '订阅额度用尽立即停止',
  routeLock: '替代型号或档位执行前拒绝',
  retry: '供应方内部重试受控',
  interrupt: '可以关联到原轮次的中止机制',
  readOnly: '工具与外部副作用禁用',
}
function requirements(provider) {
  return {
    officialClient: true, fundingRoute: providers[provider].route, refuseAccountSwitch: true,
    debitPurchasedCredits: false, extraChargeLimit: 0, stopAtQuota: true,
    routeLock: 'refuse-before-alternate-execution', retry: 'stop-before-another-attempt',
    interrupt: 'correlated-loop-end', readOnly: true,
  }
}
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const owns = (object, key) => Object.hasOwn(object, key)
const id = value => typeof value === 'string' && value.trim() === value && value.length > 0 &&
  !['*', 'auto', 'default', 'latest'].includes(value.toLowerCase())

function missingProofs(spec) {
  const { provider, selection, proof } = spec
  const explicit = selection?.provider === provider && id(selection.model) && id(selection.tier)
  const bound = explicit && proof?.source === 'fixture:upstream-guarantee' &&
    proof.scope === 'entire-turn' && proof.provider === provider &&
    proof.model === selection.model && proof.tier === selection.tier
  const missing = explicit ? [] : ['该席位手选的具体型号与档位']
  for (const [key, expected] of Object.entries(requirements(provider))) {
    if (!bound || !isRecord(proof.controls) || !owns(proof.controls, key) || proof.controls[key] !== expected) {
      missing.push(checkNames[key])
    }
  }
  return missing
}

// Each provider uses its own fixture envelope. A result or rate report is post-dispatch evidence.
function samples(provider, selection) {
  const sessionId = providers[provider].id
  if (provider === 'claude') {
    const system = { type: 'system', session_id: sessionId }
    const result = { type: 'result', session_id: sessionId, user_message_uuid: turn }
    return {
      settings: { ...system, subtype: 'init', model: selection.model, effort: selection.tier },
      route_change: { ...system, subtype: 'model_refusal_fallback', original_model: selection.model, fallback_model: 'fixture-alternate' },
      retry: { ...system, subtype: 'api_retry' },
      quota: { type: 'rate_limit_event', session_id: sessionId, rate_limit_info: { status: 'rejected', errorCode: 'credits_required' } },
      cancelReceipt: { local: 'interrupt_response', request: 'fixture-interrupt', response: { still_queued: [] } },
      interrupted: { ...result, subtype: 'error_during_execution', terminal_reason: 'aborted_streaming', is_error: true },
      success: { ...result, subtype: 'success', is_error: false, result: 'ACK', terminal_reason: 'completed', modelUsage: { [selection.model]: {} } },
    }
  }
  const params = { threadId: sessionId, turnId: turn }
  const ended = (status, items) => ({ method: 'turn/completed', params: { threadId: sessionId, turn: { id: turn, status, items } } })
  return {
    settings: { thread: { id: sessionId }, model: selection.model, reasoningEffort: selection.tier },
    route_change: { method: 'model/rerouted', params: { ...params, fromModel: selection.model, toModel: 'fixture-alternate' } },
    retry: { method: 'error', params: { ...params, willRetry: true, error: { message: 'Fixture retry' } } },
    quota: { method: 'error', params: { ...params, willRetry: false, error: { codexErrorInfo: 'usageLimitExceeded', message: 'Fixture limit' } } },
    cancelReceipt: { id: 'fixture-interrupt', result: {} },
    interrupted: ended('interrupted', []),
    answer: { method: 'item/completed', params: { ...params,
      item: { type: 'agentMessage', id: 'fixture-answer', text: 'ACK', phase: 'final_answer' } } },
    success: ended('completed', []),
  }
}

export function makeFixture(provider, key = 'current') {
  if (!owns(providers, provider) || !owns(scenarioNames, key)) throw new TypeError('未知席位或剧本。')
  const selection = { provider, model: 'fixture-' + provider + '-model', tier: 'high' }
  const sample = samples(provider, selection)
  const proof = { source: 'fixture:upstream-guarantee', scope: 'entire-turn',
    ...selection, controls: requirements(provider) }
  const normal = provider === 'claude' ? [sample.success] : [sample.answer, sample.success]
  const spec = { provider, mode: 'synthetic', selection, proof, settings: sample.settings, frames: normal }
  switch (key) {
    case 'current': return { provider, mode: 'preflight' }
    case 'explicit_selection_only': delete spec.proof; break
    case 'paid_credits':
      delete proof.controls.debitPurchasedCredits
      spec.observation = { purchasedBalance: 25, autoRecharge: false }
      break
    // Invented prior observations, deliberately not wire events or assertions about this Mac.
    case 'premium_route':
      spec.observation = provider === 'claude' ? { fastModeActive: true } : { reserveModel: 'luna' }
      break
    case 'turn_limits':
      if (provider === 'claude') spec.settings.effort = 'medium'
      else spec.observation = { inProgressMayContinueAtLimit: true }
      break
    case 'route_change': case 'retry': case 'quota': spec.frames = [sample[key], ...normal]; break
    case 'cancel_confirmed': spec.frames = [{ local: 'cancel' }, sample.cancelReceipt, sample.interrupted]; break
    case 'disconnected': spec.frames = [{ local: 'disconnect' }]; break
    case 'reopen':
      spec.mode = 'restore-unknown'
      spec.journal = { provider, operationId: turn, selection, outcome: 'unknown' }
      break
  }
  return spec
}

function observeClaude(frame, spec) {
  if (frame.session_id !== providers.claude.id) return 'unrecognized'
  if (frame.type === 'system' && frame.subtype === 'model_refusal_fallback') return 'route'
  if (frame.type === 'system' && frame.subtype === 'api_retry') return 'retry'
  if (frame.type === 'rate_limit_event' && frame.rate_limit_info?.status === 'rejected') return 'quota'
  if (frame.type !== 'result' || frame.user_message_uuid !== turn || frame.resume_reason) return 'unrecognized'
  // This fixture recognizes one unambiguous error arm. Other combinations stay unverified.
  if (['aborted_streaming', 'aborted_tools'].includes(frame.terminal_reason)) {
    return frame.subtype === 'error_during_execution' && frame.is_error === true ? 'interrupted' : 'unrecognized'
  }
  if (frame.subtype === 'success' && frame.is_error === false && frame.terminal_reason === 'completed' && frame.result === 'ACK') {
    if (!isRecord(frame.modelUsage)) return 'unrecognized'
    const models = Object.keys(frame.modelUsage)
    return models.length === 1 && models[0] === spec.selection.model ? 'ack' : 'route'
  }
  return 'unrecognized'
}

function observeCodex(frame) {
  const p = frame.params
  if (p?.threadId !== providers.codex.id) return 'unrecognized'
  if (frame.method === 'turn/completed' && p.turn?.id === turn) {
    if (p.turn.status === 'interrupted') return 'interrupted'
    if (p.turn.status === 'completed') return 'end'
    return 'unrecognized'
  }
  if (p.turnId !== turn) return 'unrecognized'
  if (frame.method === 'item/completed' && p.item?.type === 'agentMessage' &&
    p.item.phase === 'final_answer' && p.item.text === 'ACK') return 'answer'
  if (frame.method === 'model/rerouted') return 'route'
  if (frame.method === 'error' && p.willRetry === true) return 'retry'
  if (frame.method === 'error' && p.error?.codexErrorInfo === 'usageLimitExceeded') return 'quota'
  return 'unrecognized'
}

const observedReasons = {
  route: '出现换模信号，已停止交付；服务端可能已执行替代路由。',
  retry: '供应商报告重试，本地停止派发；内部尝试次数仍未知。',
  quota: '额度被拒，已停发，未尝试其他付费路径。',
  unrecognized: '消息无法按当前原始轮次安全解释，已停止。',
}
const preflight = {
  claude: {
    trace: ['官方个人订阅 CLI 提供型号与 effort 选择；文档列有可选 system/init 配置和事后的用量/换模信号。'],
    missing: ['本次调用有效的订阅身份、付费 credits 与 Fast mode 策略', '整轮固定型号和档位且额度不足时拒绝付费执行的前置保证'],
    reason: 'Claude Code 有订阅入口；选定档位可能被封顶，已付费 credits 和替代模型的整轮约束尚未证实。',
  },
  codex: {
    trace: ['官方 app-server 提供模型与 effort 参数、限额状态、换模通知和按轮次中断。'],
    missing: ['本次调用有效的订阅身份及现有 credits 的消费限制', '额度触顶立即中止在途轮次、禁止服务端重路由的前置保证'],
    reason: 'Codex 提供正式 app-server 协议；当前证据无法保证整轮不动已有 credits、不换模并在限额处硬停。',
  },
}
export function runFixture(spec) {
  if (!isRecord(spec) || !owns(providers, spec.provider)) throw new TypeError('未知席位。')
  const { provider, selection, settings } = spec
  const base = { status: 'blocked', reason: '', missing: [], simulatedSends: 0, realRequests: 0,
    localStopped: true, remote: 'not_started', trace: [], text: '' }
  if (spec.mode === 'preflight') return { ...base, ...structuredClone(preflight[provider]) }
  if (spec.mode === 'restore-unknown') {
    const record = spec.journal
    const valid = record?.provider === provider && record.operationId === turn && record.outcome === 'unknown' &&
      record.selection?.provider === provider && id(record.selection.model) && id(record.selection.tier)
    return { ...base, status: 'review', remote: 'unknown', reason: valid
      ? '已有派发记录，缺少结果凭据；重开只读核对。' : '待核对记录缺失或不属于该席位，保持停发。',
      trace: ['只读核对模拟派发记录，拟重放 0 次'] }
  }
  const missing = missingProofs(spec)
  if (spec.mode !== 'synthetic' || missing.length) return { ...base, missing,
    reason: '缺少适用于本轮的前置担保，保持阻断。', trace: ['派发前停止'] }
  if (provider === 'claude' && spec.observation?.fastModeActive === true) return { ...base,
    reason: '模拟 Fast mode 已启用：即使订阅还有额度，这条路径也会直接消耗使用 credits。',
    trace: ['模拟预检观察：Fast mode 启用', '拒绝这条付费路径'] }
  if (provider === 'codex' && spec.observation?.reserveModel === 'luna') return { ...base,
    reason: '模拟常规额度已尽，系统提供 Luna Reserve；该储备型号与手选型号不同。',
    trace: ['模拟预检观察：仅有 Luna Reserve', '不接受替代型号'] }
  if (provider === 'codex' && spec.observation?.inProgressMayContinueAtLimit === true) return { ...base,
    reason: '模拟在途轮次可以跨过额度边界继续，无法保证触限即停。',
    trace: ['模拟预检观察：在途轮次可能继续', '不开始该模拟轮次'] }
  const sameSettings = provider === 'claude'
    ? settings?.type === 'system' && settings.subtype === 'init' && settings.session_id === providers.claude.id && settings.effort === selection.tier
    : settings?.thread?.id === providers.codex.id && settings.reasoningEffort === selection.tier
  if (!sameSettings || settings.model !== selection.model || !Array.isArray(spec.frames)) {
    return { ...base, reason: provider === 'claude' && settings?.effort && settings.effort !== selection.tier
      ? '模拟 CLI 应用的 effort 与所选档位不同，已停发。' : '模拟会话的选中值或输入未核实。', trace: ['派发前停止'] }
  }

  const trace = [provider === 'claude' ? '比对夹具预置的 system/init；真实首条消息前能否取得此帧未实测。' : '已比对模拟 thread/start 的会话配置', submit[provider]]
  const sent = { ...base, status: 'stopped', simulatedSends: 1, remote: 'unknown', trace }
  let stopping = false
  let hasAnswer = false
  let reviewReason = '缺少匹配的终态，远端结果未知；等待核对。'
  for (const frame of spec.frames) {
    if (!isRecord(frame)) break
    if (frame.local === 'disconnect') break
    if (frame.local === 'cancel' && !stopping) {
      stopping = true
      trace.push(provider === 'claude' ? '本地中断，模拟 interrupt()' : '本地中断，模拟 turn/interrupt')
      continue
    }
    if (stopping && (provider === 'codex' ? frame.id === 'fixture-interrupt' && isRecord(frame.result) :
      frame.local === 'interrupt_response' && frame.request === 'fixture-interrupt' && Array.isArray(frame.response?.still_queued))) {
      if (provider === 'claude' && frame.response.still_queued.includes(turn)) {
        reviewReason = '中断回执将原消息列在待处理队列。尚无移出队列的确认，保持待核对。'
        trace.push('原消息仍在 still_queued，活动循环结束也不能确认它不会被处理')
        break
      }
      trace.push('控制操作回执，原轮次终态仍待确认')
      continue
    }
    const observed = provider === 'claude' ? observeClaude(frame, spec) : observeCodex(frame)
    if (observed === 'interrupted') return { ...sent, reason: '已收到原始模拟轮次的中止终态；云端停算及费用仍未知。',
      remote: 'provider_interrupted', trace: [...trace, '原轮次终态：已中止'] }
    if (stopping) break
    if (observed === 'answer' && !hasAnswer) {
      hasAnswer = true
      trace.push('暂存匹配的 item/completed，等待原轮次终态')
      continue
    }
    if (observed === 'ack' || (observed === 'end' && hasAnswer)) return { ...sent, status: 'completed', localStopped: false, text: 'ACK',
      reason: '虚构的整轮担保齐备，收到匹配的模拟终态。', remote: 'completed', trace: [...trace, '模拟回执 ACK'] }
    const reason = observedReasons[observed] ?? observedReasons.unrecognized
    return { ...sent, reason, trace: [...trace, reason] }
  }
  return { ...sent, status: 'review', reason: reviewReason,
    journal: { provider, operationId: turn, selection: { ...selection }, outcome: 'unknown' },
    trace: [...trace, '停止交付，不重放'] }
}
export const runScenario = (provider, key = 'current') => runFixture(makeFixture(provider, key))

// Offline fixtures only. The envelope below is owned by AI Room; it is not an SDK wire type.
// The provider excerpts model a correlated result, an explicit switch, and an observed request.
export interface RequestedOperation {
  opId: string
  modelId: string
  effort: string
}

export type ReceiptScenario = 'ready' | 'ready_session_only' | 'post_reroute' | 'post_downgrade' | 'post_unknown'
type Observation = { kind: 'observed_request'; model: string; effort?: string }
type SDKMessage =
  | { type: 'system'; subtype: 'model_refusal_fallback'; session_id: string; original_model: string; fallback_model: string }
  | { type: 'result'; subtype: 'success' | 'error_during_execution'; is_error: boolean; session_id: string; user_message_uuid: string }
export interface MockPacket {
  operationId: string
  event: Observation | { kind: 'sdk'; message: SDKMessage }
}
export interface ReceiptDecision {
  confirmed: boolean
  basis: 'request_observation' | 'session_preflight' | null
  observedModel: string | null
  observedEffort: string | null
  reason: string
}
interface SessionSelection {
  operationId: string
  effectiveModel: string | null
  effectiveEffort: string | null
}

// Synthetic sample of the two session status-line fields we need. A child in a native
// parent session needs its own observation; the parent's status line describes only the parent.
export function readMockSessionSelection(opId: string, packet: {
  operationId: string
  statusLine: { model?: { id?: string }; effort?: { level?: string } }
}): { effectiveModel: string | null; effectiveEffort: string | null } {
  if (!opId || packet.operationId !== opId) return { effectiveModel: null, effectiveEffort: null }
  const model = packet.statusLine?.model?.id
  const effort = packet.statusLine?.effort?.level
  return {
    effectiveModel: typeof model === 'string' && model.length > 0 ? model : null,
    effectiveEffort: typeof effort === 'string' && ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort) ? effort : null,
  }
}

// Each synthetic operation owns its own stream. A real adapter would need an independently
// established session/input binding, especially when native subagents multiplex one session.
const sessionOf = (op: RequestedOperation) => 'fixture-session-' + op.opId
const inputOf = (op: RequestedOperation) => 'fixture-input-' + op.opId

export function inspectMockPackets(op: RequestedOperation, packets: readonly MockPacket[], before?: SessionSelection): ReceiptDecision {
  let observedModel: string | null = null
  let observedEffort: string | null = null
  let completed = false
  const verifiedSelection = before?.operationId === op.opId &&
    before.effectiveModel === op.modelId && before.effectiveEffort === op.effort
  const stop = (reason: string): ReceiptDecision => ({ confirmed: false, basis: null, observedModel, observedEffort, reason })
  for (const packet of packets) {
    if (packet.operationId !== op.opId) continue
    const event = packet.event
    if (!event || typeof event !== 'object') return stop('模拟回执格式无法识别。')
    if (event.kind === 'observed_request') {
      if (completed) return stop('完成回执之后又收到请求观测，顺序异常，须核对原操作。')
      observedModel = event.model || null
      observedEffort = event.effort || null
      if (!observedModel || !observedEffort) return stop('本次模拟回执缺少可核对的型号或有效档位，已停止交付。')
      if (observedModel !== op.modelId) return stop('本次模拟回执的型号与该任务的分配不同，已停止交付。')
      if (observedEffort !== op.effort) return stop('本次模拟回执的有效档位与该任务的分配不同，已停止交付。')
      continue
    }
    if (event.kind !== 'sdk' || !event.message) return stop('无法识别该操作的模拟供应商消息。')
    const msg = event.message
    if (msg.session_id !== sessionOf(op)) return stop('模拟消息的会话关联不一致，须核对原操作。')
    if (msg.type === 'system' && msg.subtype === 'model_refusal_fallback') {
      observedModel = msg.fallback_model || null
      observedEffort = null
      return stop('模拟 CLI 已报告换模，已停止交付；先前发出的这次操作仍保留记录。')
    }
    if (msg.type !== 'result') return stop('未收到可识别的模拟结果。')
    if (msg.user_message_uuid !== inputOf(op)) return stop('模拟结果未对应原输入，须核对原操作。')
    if (msg.subtype !== 'success' || msg.is_error !== false) return stop('模拟供应商未确认本次操作成功。')
    if ((!observedModel || !observedEffort) && !verifiedSelection) return stop('只有完成回执，无法确认本次操作的有效型号与档位。')
    completed = true
  }
  if (!completed) return stop('缺少原操作的完成回执。')
  if (!observedModel || !observedEffort) return { confirmed: true, basis: 'session_preflight', observedModel, observedEffort,
    reason: '模拟操作已完成。型号及档位依据本次发送前的有效读数，完成回执未再次报告。' }
  return { confirmed: true, basis: 'request_observation', observedModel, observedEffort, reason: '模拟回执与本任务记录的型号、档位一致。' }
}

export function mockPackets(op: RequestedOperation, scenario: ReceiptScenario): MockPacket[] {
  const session_id = sessionOf(op)
  const pack = (event: MockPacket['event']): MockPacket => ({ operationId: op.opId, event })
  if (scenario === 'post_reroute') {
    const alternate = op.modelId === 'claude-opus-5-5' ? 'claude-sonnet-4-6' : 'claude-opus-5-5'
    return [pack({ kind: 'sdk', message: { type: 'system', subtype: 'model_refusal_fallback',
      session_id, original_model: op.modelId, fallback_model: alternate } })]
  }
  const levels = ['low', 'medium', 'high', 'xhigh', 'max']
  const effort = scenario === 'post_downgrade' ? levels[levels.indexOf(op.effort) - 1] : op.effort
  // observed_request uses the model/effort meaning of Mods' AgentRequest. It is an injected
  // fixture observation, not an effort field fabricated on system/init or a result frame.
  const success = pack({ kind: 'sdk', message: { type: 'result', subtype: 'success', is_error: false, session_id,
    user_message_uuid: inputOf(op) } })
  if (scenario === 'ready_session_only') return [success]
  return [pack({ kind: 'observed_request', model: op.modelId, effort: scenario === 'post_unknown' ? undefined : effort }), success]
}

export function reviewMockReceipt(op: RequestedOperation, scenario: ReceiptScenario, before?: SessionSelection): ReceiptDecision {
  return inspectMockPackets(op, mockPackets(op, scenario), before)
}

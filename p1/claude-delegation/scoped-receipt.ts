// AI Room's normalized offline evidence. These fields are not a shared native wire format.
// In particular, a new Codex thread may share its root session ID with a fork.
export interface ChildBinding {
  provider: 'claude' | 'codex' | 'antigravity'
  taskId: string
  sessionId: string
  operationId: string
  threadId: string
  turnId: string
}

export interface ChildReceiptPacket {
  kind: 'child_result' | 'model_summary' | 'branch' | 'progress' | 'replacement'
  binding: ChildBinding
  status?: 'completed' | 'running' | 'failed' | 'cancelled'
  modelId?: string
  effort?: string
  models?: readonly string[]
}

interface ReceiptReview {
  confirmed: boolean
  observedModel: string | null
  observedEffort: string | null
  reason: string
}

const bindingFields = ['provider', 'taskId', 'sessionId', 'operationId', 'threadId', 'turnId'] as const
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
export function sameChildBinding(expected: ChildBinding | null | undefined, actual: ChildBinding | null | undefined): boolean {
  return !!expected && !!actual && bindingFields.every(field => nonempty(expected[field]) && actual[field] === expected[field])
}
const providers = ['claude', 'codex', 'antigravity']
const packetKinds = ['child_result', 'model_summary', 'branch', 'progress', 'replacement']
const knownStatuses = ['completed', 'running', 'failed', 'cancelled']

export function isChildReceiptPacket(raw: unknown): raw is ChildReceiptPacket {
  if (!raw || typeof raw !== 'object') return false
  const p = raw as Partial<ChildReceiptPacket>
  return !!p.kind && packetKinds.includes(p.kind) && !!p.binding && providers.includes(p.binding.provider) &&
    sameChildBinding(p.binding, p.binding) && (p.status === undefined || knownStatuses.includes(p.status)) &&
    (p.modelId === undefined || nonempty(p.modelId)) && (p.effort === undefined || nonempty(p.effort)) &&
    (p.models === undefined || Array.isArray(p.models) && p.models.every(nonempty))
}
// The engine checks its concrete fixture catalog at preflight. Bare native selectors can never
// substitute for a concrete ID here, even if a packet simply echoes that same selector.
const selectorOnly = new Set(['inherit','default','auto','best','pro','flash','opus','opusplan','sonnet','haiku','fable'])
const unresolvedEffort = new Set(['inherit','default','auto','unknown','unset'])

export function assessChildReceipt(
  expected: ChildBinding, selection: {modelId: string; effort: string}, packets: readonly ChildReceiptPacket[],
): ReceiptReview {
  let observedModel: string | null = null
  let observedEffort: string | null = null
  let matched = false
  let sawAggregate = false
  let sawBranch = false
  let sawUnrelated = false
  const stop = (reason: string): ReceiptReview => ({confirmed:false, observedModel, observedEffort, reason})
  if (!bindingFields.every(field => nonempty(expected[field])) || !nonempty(selection.modelId) || !nonempty(selection.effort)) {
    return stop('子任务缺少完整的操作关联或预期型号、档位。')
  }
  if (selectorOnly.has(selection.modelId.trim().toLowerCase()) || unresolvedEffort.has(selection.effort.trim().toLowerCase())) {
    return stop('原生选择或默认档位尚未解析成指定的具体型号与有效档位。')
  }
  for (const packet of packets) {
    if (!packet || typeof packet !== 'object') return stop('子任务的合成回执格式无效。')
    if (!sameChildBinding(expected, packet.binding)) {
      sawUnrelated = true
      continue
    }
    if (packet.kind === 'model_summary') { sawAggregate = true; continue }
    if (packet.kind === 'branch') { sawBranch = true; continue }
    if (packet.kind === 'progress') continue
    if (packet.kind !== 'child_result' && packet.kind !== 'replacement') return stop('本子任务收到无法识别的回执。')
    if (packet.kind === 'child_result' && packet.status !== 'completed') return stop('未收到本子任务明确成功的终态。')
    observedModel = nonempty(packet.modelId) ? packet.modelId : null
    observedEffort = nonempty(packet.effort) ? packet.effort : null
    if (packet.kind === 'replacement') return stop('本子任务已报告模型替代。原始指派保留，停止交付。')
    if (observedModel === null || observedEffort === null) return stop('本子任务的回执未确认具体型号或有效推理档位。')
    if (observedModel !== selection.modelId) return stop('本子任务的回执型号与指定完整型号不同，停止交付。')
    if (observedEffort !== selection.effort) return stop('本子任务的回执档位与指定档位不同，停止交付。')
    matched = true
  }
  if (matched) return { confirmed:true, observedModel, observedEffort, reason:'合成结果已关联本子任务、会话及本次操作，报告的型号和档位与指派一致。' }
  if (sawBranch) return stop('只收到会话分支或历史，缺少本子任务的完成回执。')
  if (sawAggregate) return stop('只有汇总用量或进度，无法归属本子任务的完成结果。')
  if (sawUnrelated) return stop('收到其他会话、线程或操作的结果，原子任务待核对。')
  return stop('尚缺本子任务的完成回执。')
}

import {catalog, choiceLabel as displayChoice} from '../model-selection/room.ts'
import type {Choice as DisplayChoice} from '../model-selection/room.ts'
import type {ChildBinding, ChildReceiptPacket} from './scoped-receipt.ts'

export interface Choice extends DisplayChoice {
  readonly modelId: string
  readonly effort: 'high' | 'medium'
}
const [opus, sonnet] = catalog.claude
// These pairs identify fixture inputs, never a live catalog or entitlement.
export const choices: readonly Choice[] = [
  {...opus, modelId: 'claude-opus-5-5', effort: 'high'},
  {...opus, id: 'opus-medium', tier: 'Medium', modelId: 'claude-opus-5-5', effort: 'medium'},
  {...sonnet, modelId: 'claude-sonnet-4-6', effort: 'medium'},
  {...sonnet, id: 'sonnet-high', tier: 'High', modelId: 'claude-sonnet-4-6', effort: 'high'},
]
for (const choice of choices) Object.freeze(choice)
Object.freeze(choices)
export const choiceLabel = displayChoice
export function delegatedChoice(text: string): Choice {
  return /复核|审阅|验收/u.test(text) ? choices[0] : choices[2]
}
export const nativeProfiles = {
  claude_alias: {provider:'claude',kind:'agent_family_alias',source:'parent',label:'Claude · Agent 家族别名'},
  claude_definition: {provider:'claude',kind:'custom_definition',source:'yan',label:'Claude · 自定义子代理完整 ID'},
  claude_inherit: {provider:'claude',kind:'agent_inherit',source:'inherit',label:'Claude · 子代理继承'},
  agy_tier: {provider:'antigravity',kind:'agent_model_tier',source:'parent',label:'Antigravity · 原生子代理 pro'},
  agy_inherit: {provider:'antigravity',kind:'agent_inherit',source:'parent',label:'Antigravity · 原生子代理 inherit'},
  agy_session: {provider:'antigravity',kind:'independent_session',source:'yan',label:'Antigravity · 独立会话'},
  codex_session: {provider:'codex',kind:'independent_thread',source:'yan',label:'Codex · 独立子会话'},
  codex_fork: {provider:'codex',kind:'thread_fork',source:'parent',label:'Codex · 线程分支与子轮次'},
  codex_subagent: {provider:'codex',kind:'agent_role_override',source:'parent',label:'Codex · 子代理角色模型覆盖'},
  codex_agent_inherit: {provider:'codex',kind:'agent_role_inherit',source:'parent',label:'Codex · 子代理继承母线程配置'},
  codex_model_only: {provider:'codex',kind:'agent_model_override',source:'yan',label:'Codex · 子代理仅覆盖型号'},
  codex_turn: {provider:'codex',kind:'turn_override',source:'yan',label:'Codex · 本轮请求覆盖'},
} as const
export type NativeProfile = keyof typeof nativeProfiles
const googleTarget: Choice = Object.freeze({id:'fixture-agy-high',model:'Antigravity 合成型号',tier:'High',
  modelId:'fixture-agy-model-A',effort:'high'})
const codexTarget: Choice = Object.freeze({id:'fixture-codex-medium',model:'Codex 合成型号',tier:'Medium',
  modelId:'fixture-codex-model-B',effort:'medium'})
const codexParentTarget: Choice = Object.freeze({id:'fixture-codex-parent-high',model:'Codex 合成母线程型号',tier:'High',
  modelId:'fixture-codex-model-A',effort:'high'})
export function nativeChoice(profile: NativeProfile, parent: Choice | null): Choice | null {
  const provider = nativeProfiles[profile].provider
  if (provider === 'codex') return profile === 'codex_fork' || profile === 'codex_agent_inherit' ? codexParentTarget : codexTarget
  if (provider === 'antigravity') return googleTarget
  return profile === 'claude_inherit' ? parent : profile === 'claude_alias' ? choices[2] : choices[0]
}
export interface NativePlan {
  profile: NativeProfile
  provider: ChildBinding['provider']
  kind: string
  assignedBy: 'yan' | 'parent'
  rawModel: string | null
  rawEffort: string | null
  target: Choice
  binding: ChildBinding
  parentSessionId: string
  parentSelection: {modelId: string; effort: string} | null
  forkedFromThreadId: string | null
}
export interface NativeHandshake {
  binding: ChildBinding
  rawModel: string | null
  rawEffort: string | null
  reportedModel: string | null
  reportedEffort: string | null
  matched: boolean
}
export const scenarioNames = {
  ready: '正常模拟', ready_session_only: '仅有操作前读数与关联成功包',
  unknown_model: '请求前型号未知', unknown_effort: '请求前档位未知',
  foreign_scope: '收到其他操作的状态行', unavailable: '手选型号不可用',
  reroute: '请求前发现换模', downgrade: '请求前发现降档', quota: '订阅额度不足', payment_unknown: '付费路径未知',
  api_route: '关联的 API 组织渠道', unknown_route: '渠道未报告', foreign_route: '渠道证据属于其他分支',
  paid_credits: '需要动用已有付费余额', disconnect: '模拟派发后断线', post_reroute: '回执报告换模',
  post_downgrade: '回执报告降档', post_unknown: '回执缺少实际档位',
  alias_only: '握手只有原生别名、继承标记或档位', allowed_replacement: '允许列表把目标替换为其他型号',
  foreign_child_receipt: '收到兄弟子任务的回执', summary_only: '仅有多模型汇总',
  summary_with_child: '多模型汇总及本子任务回执', branch_only: '仅有分支创建通知',
} as const
export type Scenario = keyof typeof scenarioNames
export type Source = 'yan' | 'parent' | 'inherit'
export type Scope = 'parent' | 'child'
export type ReceiptBasis = 'request_observation' | 'session_preflight' | null
export type Status = 'planned' | 'blocked' | 'completed' | 'interrupted_needs_review' | 'aborted'
export interface UsageRoute {
  provider: ChildBinding['provider']
  operationId: string
  channel: 'personal_subscription' | 'api_organization' | 'unknown'
}
export interface Evidence {
  // Early offline histories had no operation-bound route observation.
  route?: UsageRoute
  choice: Choice
  effectiveModel: string | null
  effectiveEffort: string | null
  available: boolean | null
  included: boolean | null
  paidCredits: boolean | null
  allowed: boolean
  reason: string
  handshake?: NativeHandshake
}
export interface Task {
  id: string
  parentTaskId: string | null
  scope: Scope
  text: string
  source: Source
  choice: Choice
  status: Status
  reason: string
  scenario: Scenario
  opId: string | null
  prepared: Evidence | null
  receipt: string | null
  basis: ReceiptBasis
  observedModel: string | null
  observedEffort: string | null
  nativePlan: NativePlan | null
  nativeReceipt: readonly ChildReceiptPacket[] | null
  nativeNotes: readonly {sessionId:string; text:string; seq:number}[]
}
export type Kind = 'parent_selection' | 'plan' | 'child_selection' | 'scenario' | 'blocked' |
  'dispatch' | 'receipt' | 'drift' | 'abort' | 'native_note'
export interface RoomEvent {
  seq: number
  kind: Kind
  text: string
  taskId: string | null
  opId: string | null
  choice: Choice | null
  source: Source | null
  scope?: Scope
  parentTaskId?: string | null
  scenario?: Scenario
  evidence?: Evidence
  observedModel?: string | null
  observedEffort?: string | null
  basis?: ReceiptBasis
  nativePlan?: NativePlan
  nativeReceipt?: readonly ChildReceiptPacket[]
  sessionId?: string
}
export interface Snapshot {
  seq: number
  parent: Choice | null
  tasks: readonly Task[]
  events: readonly RoomEvent[]
  previews: Readonly<Record<string, Evidence | null>>
  realRequests: 0
  simulatedSends: number
}
export type Command =
  | {type: 'select_parent'; choiceId: string; expectSeq: number}
  | {type: 'plan'; scope: Scope; text: string; source: Source; choiceId?: string; expectSeq: number; parentTaskId?: string; nativeProfile?: NativeProfile}
  | {type: 'native_note'; taskId: string; sessionId: string; text: string; expectSeq: number}
  | {type: 'select_child'; taskId: string; source: Source; choiceId?: string; expectSeq: number}
  | {type: 'scenario'; taskId: string; scenario: Scenario; expectSeq: number}
  | {type: 'send' | 'abort'; taskId: string; expectSeq: number}
  | {type: 'ack'; taskId: string; opId: string}
export interface RoomPort {
  export(): Snapshot
  subscribe(fn: () => void): () => void
  dispatch(command: Command): boolean
}

export function canDelegate(task: Pick<Task, 'scope' | 'status'>): boolean {
  return task.scope === 'parent' && (task.status === 'planned' || task.status === 'completed')
}
const nativeScenes: Scenario[] = ['alias_only','allowed_replacement','foreign_child_receipt','summary_only','summary_with_child','branch_only']
export function availableScenarios(task: Pick<Task,'nativePlan'>): Scenario[] {
  const p = task.nativePlan
  return (Object.keys(scenarioNames) as Scenario[]).filter(s => {
    if (!p) return !nativeScenes.includes(s)
    if (s === 'ready_session_only') return false
    if (s === 'allowed_replacement') return p.provider === 'claude'
    if (s === 'branch_only') return p.provider === 'codex'
    if (s === 'alias_only') return ['claude_alias','claude_inherit','agy_tier','agy_inherit','codex_fork','codex_agent_inherit'].includes(p.profile)
    return true
  })
}

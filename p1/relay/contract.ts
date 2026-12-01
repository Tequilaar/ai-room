import type { Agent, Choice, Scenario } from '../model-selection/room.ts'
export { agents, agentNames, catalog, choiceLabel, scenarioNames } from '../model-selection/room.ts'
export type { Agent, Choice, Scenario } from '../model-selection/room.ts'

export const plans = {
  normal: '正常接力', decision: '执行前由 Yan 决定',
  lost_receipt: 'Claude 已执行，回执中断', unknown: 'Claude 派发后结果未知',
} as const
export type Plan = keyof typeof plans
export const sample = '请整理本轮草稿，交给 Claude 评阅，再请 Codex 核对。'
export type Actor = Agent | 'yan' | 'system'
export type Status = 'ready' | 'dispatched' | 'executed' | 'awaiting_decision' | 'blocked' |
  'interrupted_needs_review' | 'completed' | 'aborted'
export const statusNames: Record<Status, string> = {
  ready: '准备接力', dispatched: '已派发，等待结果', executed: '产物已保存，等待回执',
  awaiting_decision: '等待 Yan 决定', blocked: '派发已停止',
  interrupted_needs_review: '已中断，等待核对', completed: '验收完成', aborted: '已中止',
}
export type Kind = 'selection' | 'condition' | 'original' | 'dispatch' | 'artifact' |
  'receipt' | 'handoff' | 'decision_required' | 'decision' | 'blocked' | 'interrupted' |
  'resume' | 'complete' | 'abort'
export interface RelayEvent {
  event_id: string
  seq: number
  task_id: string | null
  idempotency_key: string
  actor: Actor
  kind: Kind
  text: string
  agent: Agent | null
  choice: Choice | null
  op_id: string | null
  refs: string[]
  attachments: { id: string; name: string; text: string }[]
  handoff_refs: string[]
  native_session_map: Record<Agent, null>
  plan?: Plan
  condition?: Scenario
  approved?: boolean
  catalog_match?: boolean
}
export interface Task {
  id: string
  plan: Plan
  agent: Agent
  status: Status
  reason: string
  opId: string | null
  canResume: boolean
}
export interface Snapshot {
  events: readonly RelayEvent[]
  selections: Record<Agent, Choice | null>
  scenarios: Record<Agent, Scenario>
  task: Task | null
}
export type Command =
  | { type: 'select'; agent: Agent; choiceId: string }
  | { type: 'condition'; agent: Agent; scenario: Scenario }
  | { type: 'start'; text: string; plan: Plan; expectSeq: number }
  | { type: 'tick' | 'disconnect' | 'resume' | 'abort' | 'approve' | 'reject'; taskId: string; expectSeq: number }
  | { type: 'ack'; taskId: string; opId: string }
export interface Port {
  export(): Snapshot
  subscribe(listener: () => void): () => void
  dispatch(command: Command): boolean
}

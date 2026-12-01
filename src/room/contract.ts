/** The sole boundary for the UI, the deterministic simulator and future adapters. */
export const agents = ['neon', 'claude', 'codex'] as const
export type Agent = (typeof agents)[number]
export type Actor = Agent | 'yan' | 'system'
export const actorNames: Record<Actor, string> = {
  yan: 'Yan',
  neon: 'Neon',
  claude: 'Claude',
  codex: 'Codex',
  system: '系统',
}

export const scenarios = {
  success: '正常接力',
  hop_limit: '跳数上限',
  approval: '审批与暂停',
  scope: '范围外写入',
  quota: '额度耗尽',
  contention: '双写竞争',
  recovery: '写入中刷新',
  checkpoints: '两次独立压缩',
} as const
export type Scenario = keyof typeof scenarios
export const actions = { draft: '写入草稿', handoff: '写入交接文档', replace: '覆盖附件' } as const
export type WriteAction = keyof typeof actions
export type Status =
  | 'running'
  | 'paused'
  | 'awaiting_approval'
  | 'interrupted_needs_review'
  | 'quota_exhausted'
  | 'hop_limit'
  | 'completed'
  | 'aborted'
export type NativeMap = Readonly<Record<Agent, string | null>>
export interface Ref {
  readonly id: string
  readonly name: string
  readonly text: string
}
export type Kind =
  'message' | 'task' | 'handoff' | 'tool' | 'approval' | 'write' | 'blocked' | 'status' | 'checkpoint'
export interface RoomEvent {
  readonly event_id: string
  readonly seq: number
  readonly task_id: string | null
  readonly idempotency_key: string
  readonly actor: Actor
  readonly kind: Kind
  readonly text: string
  readonly attachments: readonly Ref[]
  readonly handoff_refs: readonly Ref[]
  readonly native_session_map: NativeMap
}
export interface WriteRequest {
  readonly actor: Agent
  readonly action: WriteAction
}
export interface Task {
  readonly id: string
  readonly scenario: Scenario
  readonly status: Status
  readonly agent: Agent
  readonly writer: Agent | null
  readonly hops: number
  readonly step: number
  readonly scopes: readonly WriteAction[]
  readonly pending: WriteRequest | null
  readonly unknown: WriteRequest | null
  readonly exhausted: Agent | null
}
export interface Checkpoint {
  readonly id: string
  readonly from_seq: number
  readonly to_seq: number
  readonly summary: string
  readonly handoff_refs: readonly Ref[]
  readonly native_session_map: NativeMap
}
export interface Snapshot {
  readonly version: 1
  readonly paused: boolean
  readonly events: readonly RoomEvent[]
  readonly task: Task | null
  readonly checkpoints: readonly Checkpoint[]
}
export type Command =
  | { type: 'send'; text: string; scopes?: readonly WriteAction[] }
  | { type: 'play'; scenario: Scenario; scopes?: readonly WriteAction[] }
  | { type: 'step' | 'pause' | 'resume' | 'abort' | 'checkpoint' }
  | { type: 'decide'; approve: boolean }
  | { type: 'review'; continue: boolean }
  | { type: 'transfer'; to: Agent }
  | { type: 'write'; actor: Agent; action: WriteAction }
export interface RoomPort {
  dispatch(command: Command, idempotencyKey?: string): void
  subscribe(listener: () => void): () => void
  export(): Snapshot
  export(checkpointId: string): string
}
export function isOpen(task: Task | null): task is Task {
  return task !== null && task.status !== 'completed' && task.status !== 'aborted'
}

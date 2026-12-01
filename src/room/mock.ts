import { actions, actorNames, agents, scenarios } from './contract'
import type {
  Checkpoint,
  Command,
  NativeMap,
  Ref,
  RoomEvent,
  RoomPort,
  Snapshot,
  Status,
  Task,
  WriteRequest,
} from './contract'
import { canAutoStep, emptyArchive, interrupt, reduceCommand } from './state'
import type { Archive } from './state'

export const storageKey = 'ai-room.p0.v1'
export interface MockOptions {
  storage: Pick<Storage, 'getItem' | 'setItem'>
  autoAdvance?: boolean
  intervalMs?: number
  onError?: (error: unknown) => void
}

const statuses: readonly Status[] = [
  'running',
  'paused',
  'awaiting_approval',
  'interrupted_needs_review',
  'quota_exhausted',
  'hop_limit',
  'completed',
  'aborted',
]
const kinds = ['message', 'task', 'handoff', 'tool', 'approval', 'write', 'blocked', 'status', 'checkpoint']

function record(item: unknown): item is Record<string, unknown> {
  return typeof item === 'object' && item !== null && !Array.isArray(item)
}
function own(item: unknown, map: object): item is string {
  return typeof item === 'string' && Object.hasOwn(map, item)
}
function agent(item: unknown) {
  return agents.some((a) => a === item)
}
function status(item: unknown) {
  return statuses.some((s) => s === item)
}
function nativeMap(item: unknown): item is NativeMap {
  return record(item) && agents.every((a) => item[a] === null || typeof item[a] === 'string')
}
function refs(item: unknown): item is readonly Ref[] {
  return (
    Array.isArray(item) &&
    item.every(
      (r) => record(r) && typeof r.id === 'string' && typeof r.name === 'string' && typeof r.text === 'string'
    )
  )
}
function event(item: unknown, index: number): item is RoomEvent {
  return (
    record(item) &&
    item.seq === index + 1 &&
    item.event_id === 'evt-' + item.seq &&
    (item.task_id === null || typeof item.task_id === 'string') &&
    typeof item.idempotency_key === 'string' &&
    own(item.actor, actorNames) &&
    kinds.some((k) => k === item.kind) &&
    typeof item.text === 'string' &&
    refs(item.attachments) &&
    refs(item.handoff_refs) &&
    nativeMap(item.native_session_map)
  )
}
function request(item: unknown): item is WriteRequest {
  return record(item) && agent(item.actor) && own(item.action, actions)
}
function integer(item: unknown): item is number {
  return typeof item === 'number' && Number.isSafeInteger(item) && item >= 0
}
function task(item: unknown): item is Task {
  if (
    !record(item) ||
    typeof item.id !== 'string' ||
    !own(item.scenario, scenarios) ||
    !status(item.status) ||
    !agent(item.agent) ||
    !integer(item.step) ||
    !integer(item.hops) ||
    item.hops > 3 ||
    !Array.isArray(item.scopes) ||
    !item.scopes.every((s) => own(s, actions)) ||
    !(item.exhausted === null || agent(item.exhausted))
  )
    return false
  const writable = item.status !== 'completed' && item.status !== 'aborted'
  if (writable ? !agent(item.writer) : item.writer !== null) return false
  return (
    [item.pending, item.unknown].every((r) => r === null || (request(r) && r.actor === item.writer)) &&
    !(item.unknown && item.pending) &&
    !(item.status === 'awaiting_approval' && !item.pending)
  )
}
function checkpoint(item: unknown, count: number): item is Checkpoint {
  return (
    record(item) &&
    typeof item.id === 'string' &&
    typeof item.summary === 'string' &&
    integer(item.from_seq) &&
    item.from_seq > 0 &&
    integer(item.to_seq) &&
    item.to_seq >= item.from_seq &&
    item.to_seq <= count &&
    refs(item.handoff_refs) &&
    nativeMap(item.native_session_map)
  )
}
function read(raw: string): Archive {
  let obj: unknown
  try {
    obj = JSON.parse(raw)
  } catch {
    throw new Error('房间存档不是有效的 JSON，原文已保留。')
  }
  if (record(obj) && record(obj.view) && (obj.pausedFrom === null || status(obj.pausedFrom))) {
    const v = obj.view
    if (
      v.version === 1 &&
      typeof v.paused === 'boolean' &&
      Array.isArray(v.events) &&
      v.events.every(event) &&
      new Set(v.events.map((e) => e.idempotency_key)).size === v.events.length &&
      (v.task === null || task(v.task)) &&
      Array.isArray(v.checkpoints) &&
      v.checkpoints.every((cp) => checkpoint(cp, (v.events as RoomEvent[]).length)) &&
      new Set(v.checkpoints.map((cp) => cp.id)).size === v.checkpoints.length &&
      Array.isArray(obj.keys) &&
      obj.keys.every((k) => typeof k === 'string')
    )
      return obj as unknown as Archive
  }
  throw new Error('无法核对已有房间存档，已保留数据并停止写入。')
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}

export function createMockRoomPort(options: MockOptions): RoomPort & { dispose(): void } {
  const { storage, autoAdvance = true, intervalMs = 1800 } = options
  let raw = storage.getItem(storageKey)
  let archive = raw === null ? emptyArchive() : read(raw)
  const recovered = interrupt(archive)
  if (recovered !== archive) {
    const json = JSON.stringify(recovered)
    storage.setItem(storageKey, json)
    raw = json
  }
  archive = freeze(recovered)
  const listeners = new Set<() => void>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  function clearTimer() {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }
  function dispose() {
    disposed = true
    clearTimer()
    listeners.clear()
  }
  function schedule(reset: boolean) {
    if (reset || !canAutoStep(archive.view)) clearTimer()
    if (!disposed && autoAdvance && timer === null && canAutoStep(archive.view)) {
      timer = setTimeout(() => {
        timer = null
        dispatch({ type: 'step' })
      }, intervalMs)
    }
  }
  function dispatch(command: Command, idempotencyKey?: string) {
    if (disposed || (idempotencyKey !== undefined && archive.keys.includes(idempotencyKey))) return
    if (idempotencyKey === '') throw new Error('幂等键不能为空。')
    const key =
      idempotencyKey === undefined
        ? 'local/' + (archive.view.events.length + 1)
        : 'command/' + JSON.stringify(idempotencyKey)
    const next = reduceCommand(archive, command, key, idempotencyKey)
    if (next === archive) return
    try {
      // The owner holds the room-level Web Lock. Also reject stale handles defensively.
      if (storage.getItem(storageKey) !== raw) throw new Error('房间存档已变化，请刷新后核对。')
      const json = JSON.stringify(next)
      storage.setItem(storageKey, json)
      raw = json
    } catch (error) {
      dispose()
      if (options.onError) {
        options.onError(error)
        return
      }
      throw error
    }
    const before = archive.view.task
    archive = freeze(next)
    schedule(before !== next.view.task || command.type === 'step')
    for (const listener of listeners) listener()
  }
  function exportData(): Snapshot
  function exportData(id: string): string
  function exportData(id?: string): Snapshot | string {
    if (id === undefined) return archive.view
    const cp = archive.view.checkpoints.find((item) => item.id === id)
    if (!cp) throw new Error('未找到指定检查点：' + id)
    const entries = archive.view.events.slice(cp.from_seq - 1, cp.to_seq)
    return (
      [
        JSON.stringify({ type: 'checkpoint', ...cp }),
        ...entries.map((e) => JSON.stringify({ type: 'event', ...e })),
      ].join('\n') + '\n'
    )
  }
  return {
    dispatch,
    export: exportData,
    dispose,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

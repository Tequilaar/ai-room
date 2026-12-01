import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, RoomEvent, RoomPort, Scenario, Snapshot, Status, Task } from '../src/room/contract'
import { createMockRoomPort } from '../src/room/mock'

// A fresh port sees the same persisted strings after a simulated page reload.
function memoryStorage(): Storage {
  const entries = new Map<string, string>()
  return {
    get length() {
      return entries.size
    },
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value)
    },
    removeItem: (key) => {
      entries.delete(key)
    },
    clear: () => {
      entries.clear()
    },
    key: (index) => [...entries.keys()][index] ?? null,
  }
}

function open(storage = memoryStorage()): RoomPort {
  return createMockRoomPort({ storage, autoAdvance: false })
}

function task(port: RoomPort): Task {
  const current = port.export().task
  expect(current).not.toBeNull()
  return current!
}

function until(port: RoomPort, predicate: (current: Task) => boolean): Task {
  for (let steps = 0; steps < 30; steps++) {
    if (predicate(task(port))) return task(port)
    port.dispatch({ type: 'step' })
  }
  throw new Error('Scenario did not reach expected state: ' + JSON.stringify(task(port)))
}

function untilStatus(port: RoomPort, status: Status) {
  return until(port, (current) => current.status === status)
}

function start(port: RoomPort, scenario: Scenario) {
  port.dispatch({ type: 'play', scenario })
}

function writes(port: RoomPort) {
  return port.export().events.filter((event) => event.kind === 'write')
}

function expectPrefix(before: readonly RoomEvent[], after: readonly RoomEvent[]) {
  expect(after.slice(0, before.length)).toEqual(before)
  expect(new Set(after.map((event) => event.event_id)).size).toBe(after.length)
  expect(after.every((event, index) => index === 0 || event.seq > after[index - 1]!.seq)).toBe(true)
}

function validateEvent(event: RoomEvent) {
  expect(event.event_id).toEqual(expect.any(String))
  expect(event.idempotency_key.length).toBeGreaterThan(0)
  expect(Number.isInteger(event.seq)).toBe(true)
  expect(event).toHaveProperty('task_id')
  expect(['yan', 'neon', 'claude', 'codex', 'system']).toContain(event.actor)
  expect(event.text).toEqual(expect.any(String))
  expect(Array.isArray(event.attachments)).toBe(true)
  expect(Array.isArray(event.handoff_refs)).toBe(true)
  expect(Object.keys(event.native_session_map).sort()).toEqual(['claude', 'codex', 'neon'])
}

afterEach(() => {
  vi.useRealTimers()
})

describe('room contract and task ownership', () => {
  it('records an ordinary message verbatim without waking an agent', () => {
    const room = open()
    const text = 'Neon 和 Claude 明天讨论。附件里的 Codex 是名字。'
    room.dispatch({ type: 'send', text })
    expect(room.export().task).toBeNull()
    expect(room.export().events.filter((event) => event.actor !== 'system')).toMatchObject([
      { actor: 'yan', kind: 'message', text },
    ])
    room.export().events.forEach(validateEvent)
  })

  it('awakens only the named seat; a second mention cannot seize the active task or writer', () => {
    const room = open()
    room.dispatch({ type: 'send', text: '@Claude 请先复核' })
    const first = task(room)
    expect(first).toMatchObject({ agent: 'claude', writer: 'claude', hops: 0 })
    room.dispatch({ type: 'send', text: '@Codex 这是另一条请求' })
    expect(task(room)).toMatchObject({ id: first.id, agent: 'claude', writer: 'claude' })
    start(room, 'quota')
    expect(task(room)).toMatchObject({ id: first.id, agent: 'claude', writer: 'claude' })
  })

  it('delivers one logical dispatch once and preserves its idempotency key history after reload', () => {
    const storage = memoryStorage()
    const room = open(storage)
    const send = { type: 'send', text: '幂等测试' } as const
    room.dispatch(send, 'yan-local-1')
    const ledger = JSON.stringify(room.export().events)
    room.dispatch(send, 'yan-local-1')
    expect(JSON.stringify(room.export().events)).toBe(ledger)
    const restored = open(storage)
    restored.dispatch(send, 'yan-local-1')
    expect(JSON.stringify(restored.export().events)).toBe(ledger)
    restored.dispatch(send, 'yan-local-2')
    expect(restored.export().events.filter((event) => event.text === send.text)).toHaveLength(2)
  })

  it('publishes the new stable snapshot to subscribers and honours unsubscribe', () => {
    const room = open()
    const first = room.export()
    expect(room.export()).toBe(first)
    const changes: Snapshot[] = []
    const unsubscribe = room.subscribe(() => {
      changes.push(room.export())
    })
    room.dispatch({ type: 'send', text: 'A' })
    expect(changes).toEqual([room.export()])
    expect(room.export()).not.toBe(first)
    unsubscribe()
    room.dispatch({ type: 'send', text: 'B' })
    expect(changes).toHaveLength(1)
    expect(first.events.some((event) => event.text === 'A')).toBe(false)
  })

  it('keeps exported records immutable even when a consumer tries to edit their fields', () => {
    const storage = memoryStorage()
    const room = open(storage)
    room.dispatch({ type: 'send', text: '原文' })
    const before = JSON.stringify(room.export())
    const event = room.export().events.find((item) => item.actor === 'yan')!
    expect(Reflect.set(event, 'text', '改写')).toBe(false)
    expect(Reflect.set(event.native_session_map, 'neon', 'modified')).toBe(false)
    expect(JSON.stringify(room.export())).toBe(before)
    expect(JSON.stringify(open(storage).export())).toBe(before)
  })

  it('prevents a stale port from replacing a newer local history', () => {
    const storage = memoryStorage()
    const current = open(storage)
    current.dispatch({ type: 'send', text: '第一条' })
    const onError = vi.fn()
    const stale = createMockRoomPort({ storage, autoAdvance: false, onError })
    current.dispatch({ type: 'send', text: '第二条' })
    stale.dispatch({ type: 'send', text: '过时的快照' })
    expect(onError).toHaveBeenCalledOnce()
    expect(open(storage).export()).toEqual(current.export())
  })
})

describe('agent handoff, pause and approval', () => {
  it('starts on an explicit @Neon at hop zero and completes the Neon → Claude → Codex chain', () => {
    const room = open()
    room.dispatch({ type: 'send', text: '@Neon 开始协作' })
    expect(task(room)).toMatchObject({ agent: 'neon', hops: 0 })
    const seats: [Agent, number][] = []
    until(room, (current) => {
      if (seats.at(-1)?.[0] !== current.agent) seats.push([current.agent, current.hops])
      return current.status === 'completed'
    })
    expect(seats).toEqual([
      ['neon', 0],
      ['claude', 1],
      ['codex', 2],
    ])
    expect(task(room).writer).toBeNull()
    room.export().events.forEach(validateEvent)
  })

  it('halts at three automatic handoffs before another seat can take the fourth hop', () => {
    const room = open()
    start(room, 'hop_limit')
    expect(untilStatus(room, 'hop_limit').hops).toBe(3)
    const stopped = task(room)
    const committed = writes(room)
    for (let i = 0; i < 5; i++) room.dispatch({ type: 'step' })
    expect(task(room)).toEqual(stopped)
    expect(writes(room)).toEqual(committed)
  })

  it('pauses immediately, cancels scheduled work and resumes only on command', () => {
    vi.useFakeTimers()
    const room = createMockRoomPort({ storage: memoryStorage(), autoAdvance: true, intervalMs: 200 })
    start(room, 'success')
    room.dispatch({ type: 'pause' })
    expect(task(room).status).toBe('paused')
    const paused = room.export()
    vi.advanceTimersByTime(60_000)
    expect(room.export()).toEqual(paused)
    room.dispatch({ type: 'resume' })
    expect(task(room).status).toBe('running')
    vi.advanceTimersByTime(60_000)
    expect(task(room).status).toBe('completed')
  })

  it('forces approval for an out-of-scope write and aborts on rejection', () => {
    const room = open()
    room.dispatch({ type: 'play', scenario: 'scope', scopes: ['draft'] })
    const before = writes(room)
    const pending = untilStatus(room, 'awaiting_approval')
    expect(pending.pending?.action).toBe('handoff')
    expect(pending.scopes).not.toContain('handoff')
    expect(writes(room)).toEqual(before)
    room.dispatch({ type: 'step' })
    expect(task(room).status).toBe('awaiting_approval')
    room.dispatch({ type: 'decide', approve: false })
    expect(task(room)).toMatchObject({ status: 'aborted', writer: null })
    expect(writes(room)).toEqual(before)
  })

  it('allows an in-scope writer to act directly, while a different action still needs approval', () => {
    const room = open()
    room.dispatch({ type: 'send', text: '@Neon 使用此任务的许可', scopes: ['draft'] })
    room.dispatch({ type: 'write', actor: 'neon', action: 'draft' })
    expect(writes(room)).toMatchObject([{ actor: 'neon' }])
    expect(task(room).status).toBe('running')
    room.dispatch({ type: 'write', actor: 'neon', action: 'handoff' })
    expect(task(room)).toMatchObject({
      status: 'awaiting_approval',
      pending: { actor: 'neon', action: 'handoff' },
    })
    expect(writes(room)).toHaveLength(1)
  })

  it('requires explicit approval for each high-risk request even when its action is in scope', () => {
    const room = open()
    room.dispatch({ type: 'send', text: '@Neon 帮我写草稿', scopes: ['draft', 'replace'] })
    const write = { type: 'write', actor: 'neon', action: 'replace' } as const
    room.dispatch(write, 'danger-1')
    expect(task(room)).toMatchObject({
      status: 'awaiting_approval',
      pending: { actor: 'neon', action: 'replace' },
    })
    expect(writes(room)).toHaveLength(0)
    room.dispatch({ type: 'decide', approve: true }, 'decision-1')
    const approvedWrites = writes(room)
    expect(approvedWrites).toHaveLength(1)
    room.dispatch({ type: 'decide', approve: true }, 'decision-1')
    expect(writes(room)).toEqual(approvedWrites)
    room.dispatch(write, 'danger-2')
    expect(task(room).status).toBe('awaiting_approval')
    expect(writes(room)).toEqual(approvedWrites)
  })
})

describe('quota and exclusive writer', () => {
  it('identifies the exhausted seat and performs no background retry or substitution', () => {
    vi.useFakeTimers()
    const room = createMockRoomPort({ storage: memoryStorage(), autoAdvance: true, intervalMs: 200 })
    start(room, 'quota')
    vi.advanceTimersByTime(60_000)
    const exhausted = room.export()
    expect(exhausted.task?.status).toBe('quota_exhausted')
    expect(exhausted.task?.exhausted).toBe(exhausted.task?.agent)
    expect(['neon', 'claude', 'codex']).toContain(exhausted.task?.exhausted)
    vi.advanceTimersByTime(600_000)
    expect(room.export()).toEqual(exhausted)
  })

  it('blocks a competing writer, records the refusal, and admits it only after explicit transfer', () => {
    const room = open()
    start(room, 'contention')
    const before = room.export().events.length
    room.dispatch({ type: 'step' })
    expect(room.export().events.slice(before)).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'blocked', actor: 'system' })])
    )
    expect(writes(room)).toHaveLength(0)
    expect(task(room).writer).toBe('neon')
    room.dispatch({ type: 'transfer', to: 'claude' })
    expect(task(room).writer).toBe('claude')
    room.dispatch({ type: 'write', actor: 'neon', action: 'draft' })
    expect(writes(room)).toHaveLength(0)
    room.dispatch({ type: 'write', actor: 'claude', action: 'draft' })
    expect(writes(room)).toMatchObject([{ actor: 'claude' }])
  })
})

describe('reload and explicit reconciliation', () => {
  it.each(['scope', 'recovery'] as const)(
    'preserves the global pause and requires separate reconciliation after reloading %s',
    (scenario) => {
      const storage = memoryStorage()
      const room = open(storage)
      start(room, scenario)
      const held = until(room, (current) => Boolean(current.pending || current.unknown))
      room.dispatch({ type: 'pause' })
      const restored = open(storage)
      expect(restored.export().paused).toBe(true)
      expect(task(restored)).toMatchObject({
        status: 'interrupted_needs_review',
        id: held.id,
        writer: held.writer,
        pending: held.pending,
        unknown: held.unknown,
      })
      restored.dispatch({ type: 'resume' })
      expect(restored.export().paused).toBe(false)
      expect(task(restored).status).toBe('interrupted_needs_review')
      restored.dispatch({ type: 'step' })
      restored.dispatch({ type: 'decide', approve: true })
      expect(writes(restored)).toEqual(writes(room))
      restored.dispatch({ type: 'review', continue: true })
      if (held.pending) {
        expect(task(restored)).toMatchObject({ status: 'awaiting_approval', pending: held.pending })
      } else {
        untilStatus(restored, 'completed')
      }
      expect(writes(restored)).toEqual(writes(room))
    }
  )

  it('cannot bypass a paused approval by reviewing first and trying to write before unpausing', () => {
    const storage = memoryStorage()
    const room = open(storage)
    start(room, 'scope')
    const held = untilStatus(room, 'awaiting_approval')
    room.dispatch({ type: 'pause' })
    const restored = open(storage)
    restored.dispatch({ type: 'review', continue: true })
    expect(restored.export().paused).toBe(true)
    restored.dispatch({ type: 'step' })
    restored.dispatch({ type: 'decide', approve: true })
    restored.dispatch({ type: 'write', actor: 'neon', action: 'draft' })
    expect(task(restored).pending).toEqual(held.pending)
    expect(writes(restored)).toEqual(writes(room))
    restored.dispatch({ type: 'resume' })
    if (task(restored).status === 'interrupted_needs_review') {
      restored.dispatch({ type: 'review', continue: true })
    }
    expect(task(restored).status).toBe('awaiting_approval')
    expect(writes(restored)).toEqual(writes(room))
  })

  it('recovers the running task and its write lock, then waits with no scheduled replay', () => {
    vi.useFakeTimers()
    const storage = memoryStorage()
    const room = open(storage)
    start(room, 'success')
    const before = room.export()
    const restored = createMockRoomPort({ storage, autoAdvance: true, intervalMs: 200 })
    expect(task(restored)).toMatchObject({
      id: before.task?.id,
      writer: before.task?.writer,
      status: 'interrupted_needs_review',
      hops: before.task?.hops,
      step: before.task?.step,
    })
    expectPrefix(before.events, restored.export().events)
    const awaitingYan = restored.export()
    vi.advanceTimersByTime(60_000)
    expect(restored.export()).toEqual(awaitingYan)
    restored.dispatch({ type: 'step' })
    expect(task(restored).status).toBe('interrupted_needs_review')
    restored.dispatch({ type: 'review', continue: false })
    expect(task(restored)).toMatchObject({ status: 'aborted', writer: null })
    expect(open(storage).export().task?.status).toBe('aborted')
  })

  it('preserves pending approval across reload; review and continue cannot authorize the write', () => {
    const storage = memoryStorage()
    const room = open(storage)
    start(room, 'scope')
    const pending = untilStatus(room, 'awaiting_approval')
    const before = writes(room)
    const restored = open(storage)
    expect(task(restored)).toMatchObject({
      status: 'interrupted_needs_review',
      id: pending.id,
      writer: pending.writer,
      pending: pending.pending,
    })
    restored.dispatch({ type: 'review', continue: true })
    expect(task(restored)).toMatchObject({ status: 'awaiting_approval', pending: pending.pending })
    expect(writes(restored)).toEqual(before)
    restored.dispatch({ type: 'decide', approve: true })
    expect(writes(restored)).toHaveLength(before.length + 1)
  })

  it('retains the unresolved write on repeated reloads; continuation skips the original attempt', () => {
    const storage = memoryStorage()
    const room = open(storage)
    start(room, 'recovery')
    const uncertain = until(room, (current) => current.unknown !== null)
    const before = room.export()
    const restored = open(storage)
    expect(task(restored)).toMatchObject({
      status: 'interrupted_needs_review',
      id: uncertain.id,
      writer: uncertain.writer,
      unknown: uncertain.unknown,
    })
    expectPrefix(before.events, restored.export().events)
    const again = open(storage)
    expectPrefix(restored.export().events, again.export().events)
    const originals = writes(room)
    expect(writes(again)).toEqual(originals)
    again.dispatch({ type: 'review', continue: true }, 'yan-reconciled')
    untilStatus(again, 'completed')
    again.dispatch({ type: 'review', continue: true }, 'yan-reconciled')
    expect(writes(again)).toEqual(originals)
    expectPrefix(before.events, again.export().events)
    expect(open(storage).export()).toEqual(again.export())
  })
})

type ExportLine = Record<string, unknown> & { type: string }

function readJSONL(jsonl: string): ExportLine[] {
  return jsonl
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as ExportLine)
}

describe('append-only ledger and independent checkpoints', () => {
  it('exports two successive checkpoints as distinct, self-contained JSONL documents without rewriting history', () => {
    const storage = memoryStorage()
    const room = open(storage)
    // Multiline message content must remain escaped on one physical JSONL line.
    const note = '记录一行。\n第二行含 “中文”、emoji 🧪 和 Tab\t。'
    room.dispatch({ type: 'send', text: note })
    start(room, 'success')
    untilStatus(room, 'completed')
    const original = JSON.parse(JSON.stringify(room.export().events)) as RoomEvent[]
    const history = original.filter((event) => event.kind === 'message')
    room.dispatch({ type: 'checkpoint' }, 'compress-1')
    const first = room.export().checkpoints[0]!
    const firstJSONL = room.export(first.id)
    room.dispatch({ type: 'checkpoint' }, 'compress-2')
    const checkpoints = room.export().checkpoints
    expect(checkpoints).toHaveLength(2)
    expect(new Set(checkpoints.map((item) => item.id)).size).toBe(2)
    const second = checkpoints[1]!
    room.dispatch({ type: 'checkpoint' }, 'compress-2')
    expect(room.export().checkpoints).toHaveLength(2)
    expect(room.export(first.id)).toBe(firstJSONL)
    expect(room.export(second.id)).not.toBe(firstJSONL)
    const events = room.export().events
    expectPrefix(original, events)
    expect(events.filter((event) => event.kind === 'message')).toEqual(history)
    expect(history).toEqual(expect.arrayContaining([expect.objectContaining({ text: note })]))

    for (const cp of checkpoints) {
      expect(cp.from_seq).toBeLessThanOrEqual(cp.to_seq)
      expect(cp.summary.length).toBeGreaterThan(0)
      expect(Array.isArray(cp.handoff_refs)).toBe(true)
      expect(Object.keys(cp.native_session_map).sort()).toEqual(['claude', 'codex', 'neon'])
      const [header, ...lines] = readJSONL(room.export(cp.id))
      expect(header).toEqual({ type: 'checkpoint', ...cp })
      const covered = events.filter((event) => cp.from_seq <= event.seq && event.seq <= cp.to_seq)
      expect(lines).toEqual(covered.map((event) => ({ type: 'event', ...event })))
      const checkpointRefIds = cp.handoff_refs.map((ref) => ref.id)
      for (const event of covered) {
        expect(checkpointRefIds).toEqual(expect.arrayContaining(event.handoff_refs.map((ref) => ref.id)))
      }
      expect(lines.length).toBeGreaterThan(0)
    }
    const restored = open(storage)
    expect(restored.export().checkpoints).toEqual(checkpoints)
    expect(restored.export(first.id)).toBe(firstJSONL)
    expect(restored.export(second.id)).toBe(room.export(second.id))
  })
})

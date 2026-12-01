import assert from 'node:assert/strict'
import test from 'node:test'
import { agents, catalog, sample } from './contract.ts'
import { createRoomPort, replay } from './engine.ts'

function memoryStorage() {
  const saved = new Map()
  return {
    saved,
    fail: false,
    getItem: key => saved.get(key) ?? null,
    setItem(key, value) {
      if (this.fail) throw new Error('injected quota failure')
      saved.set(key, value)
    },
  }
}

const selections = Object.fromEntries(agents.map(agent => [agent, catalog[agent].at(-1)]))
const tickable = new Set(['ready', 'dispatched', 'executed'])
const snapshot = room => room.export()
const seq = room => snapshot(room).events.at(-1)?.seq ?? 0
const task = room => snapshot(room).task
const taskEvents = room => snapshot(room).events.filter(e => e.task_id === task(room).id)
const events = (room, kind, agent) => taskEvents(room).filter(e =>
  e.kind === kind && (agent === undefined || e.agent === agent))
const start = (room, plan = 'normal', text = sample) =>
  room.dispatch({ type: 'start', plan, text, expectSeq: seq(room) })
const action = (room, type) =>
  room.dispatch({ type, taskId: task(room).id, expectSeq: seq(room) })
const ack = (room, opId, taskId = task(room).id) => room.dispatch({ type: 'ack', taskId, opId })
const select = (room, agent, choice) => room.dispatch({ type: 'select', agent, choiceId: choice.id })

function setup(plan = 'normal', text = sample) {
  const storage = memoryStorage()
  const room = createRoomPort(storage)
  for (const agent of agents) assert.equal(select(room, agent, selections[agent]), true)
  assert.equal(start(room, plan, text), true)
  return { room, storage }
}

function advanceUntil(room, reached) {
  for (let i = 0; i < 30; i++) {
    if (reached(task(room))) return
    assert.ok(tickable.has(task(room).status), 'Unexpected stop: ' + JSON.stringify(task(room)))
    assert.equal(action(room, 'tick'), true)
  }
  assert.fail('Relay did not reach the expected state')
}
const reach = (room, status, agent) => advanceUntil(room, t =>
  t.status === status && (agent === undefined || t.agent === agent))
const samePrefix = (room, prefix) => assert.deepEqual(snapshot(room).events.slice(0, prefix.length), prefix)
function assertThreeExecutions(room) {
  for (const kind of ['dispatch', 'artifact', 'receipt']) {
    const records = events(room, kind)
    assert.deepEqual(records.map(e => e.agent), agents, 'Each agent has one ' + kind)
    assert.equal(new Set(records.map(e => e.op_id)).size, 3)
    for (const e of records) {
      const sent = events(room, 'dispatch', e.agent)[0]
      assert.equal(e.op_id, sent.op_id)
      assert.deepEqual(e.choice, selections[e.agent])
    }
  }
  assert.equal(events(room, 'original').length, 1)
  assert.equal(events(room, 'handoff').length, 2)
  assert.equal(events(room, 'complete').length, 1)
}

test('one task preserves original bytes, hand-selected bindings and causal references throughout the relay', () => {
  const original = '  ' + sample + '\n模拟交接：保留原始排版与编号 ①。  '
  const { room, storage } = setup('normal', original)
  reach(room, 'completed')
  assertThreeExecutions(room)
  assert.equal(events(room, 'original')[0].text, original)
  const seen = new Set()
  for (const e of taskEvents(room)) {
    assert.equal(e.task_id, task(room).id)
    assert.ok(!seen.has(e.event_id))
    for (const ref of [...e.refs, ...e.handoff_refs]) {
      assert.ok(seen.has(ref), 'Dangling, future or cross-task reference: ' + ref)
    }
    if (e.kind === 'artifact') {
      assert.ok(e.refs.length)
      assert.ok(e.attachments.length)
      for (const a of e.attachments) assert.ok(a.name && a.text && a.id)
    }
    if (e.kind === 'handoff') assert.ok(e.handoff_refs.length)
    seen.add(e.event_id)
  }
  const end = structuredClone(snapshot(room))
  assert.deepEqual(replay(end.events), end)
  assert.deepEqual(snapshot(createRoomPort(storage)), end)
})

test('first choice and unavailable destination both stop dispatch before an operation exists', () => {
  const s = memoryStorage()
  const room = createRoomPort(s)
  start(room)
  reach(room, 'blocked', 'neon')
  assert.equal(events(room, 'dispatch').length, 0)
  for (const agent of agents) select(room, agent, selections[agent])
  room.dispatch({ type: 'condition', agent: 'claude', scenario: 'unavailable' })
  assert.equal(task(room).status, 'blocked')
  action(room, 'resume')
  reach(room, 'blocked', 'claude')
  assert.equal(events(room, 'dispatch', 'claude').length, 0)
  assert.deepEqual(snapshot(room).selections.claude, selections.claude)
  room.dispatch({ type: 'condition', agent: 'claude', scenario: 'ready' })
  assert.equal(task(room).status, 'blocked')
  const before = seq(room)
  action(room, 'tick')
  assert.equal(seq(room), before, 'restoring availability does not retry the handoff')
  action(room, 'resume')
  reach(room, 'completed')
  assertThreeExecutions(room)
})

test('duplicate start, stale tick, wrong operation and cross-task acknowledgement cannot advance work', () => {
  const { room } = setup()
  const originalSeq = events(room, 'original')[0].seq
  const priorStart = { type: 'start', text: sample, plan: 'normal', expectSeq: originalSeq - 1 }
  const before = seq(room)
  room.dispatch(priorStart)
  assert.equal(seq(room), before)
  const command = { type: 'tick', expectSeq: seq(room), taskId: task(room).id }
  room.dispatch(command)
  const sent = structuredClone(snapshot(room))
  room.dispatch(command)
  assert.deepEqual(snapshot(room), sent)
  reach(room, 'executed', 'neon')
  const firstOp = task(room).opId
  const firstTask = task(room).id
  const executed = structuredClone(snapshot(room))
  ack(room, 'wrong-operation')
  ack(room, firstOp, 'wrong-task')
  assert.deepEqual(snapshot(room), executed)
  ack(room, firstOp)
  const acknowledged = structuredClone(snapshot(room))
  assert.equal(events(room, 'receipt', 'neon').length, 1)
  ack(room, firstOp)
  assert.deepEqual(snapshot(room), acknowledged)
  reach(room, 'completed')
  start(room, 'normal', '第二个合成任务')
  reach(room, 'executed', 'neon')
  assert.notEqual(task(room).id, firstTask)
  assert.notEqual(task(room).opId, firstOp)
  const second = structuredClone(snapshot(room))
  ack(room, firstOp, firstTask)
  ack(room, firstOp, task(room).id)
  ack(room, task(room).opId, firstTask)
  assert.deepEqual(snapshot(room), second)
})

for (const agent of agents) {
  for (const phase of ['ready', 'dispatched', 'executed']) {
    test('reopen at ' + agent + '/' + phase + ' preserves all committed work without retry', () => {
      const { storage, room } = setup()
      reach(room, phase, agent)
      const prefix = structuredClone(snapshot(room).events)
      const restored = createRoomPort(storage)
      samePrefix(restored, prefix)
      assert.equal(task(restored).status, 'interrupted_needs_review')
      const still = structuredClone(snapshot(restored))
      action(restored, 'tick')
      if (task(restored).opId) ack(restored, task(restored).opId)
      assert.deepEqual(snapshot(restored), still)
      assert.deepEqual(snapshot(createRoomPort(storage)), still, 'repeat opening cannot duplicate the interruption')
      if (phase === 'dispatched') {
        assert.equal(task(restored).canResume, false)
        action(restored, 'resume')
        assert.deepEqual(snapshot(restored), still, 'missing result cannot become a successful execution')
        action(restored, 'abort')
        assert.equal(task(restored).status, 'aborted')
        assert.equal(events(restored, 'artifact', agent).length, 0)
      } else {
        assert.equal(task(restored).canResume, true)
        action(restored, 'resume')
        reach(restored, 'completed')
        assertThreeExecutions(restored)
        samePrefix(restored, prefix)
      }
    })
  }
}

for (const [plan, hasProof] of [['lost_receipt', true], ['unknown', false]]) {
  test('injected Claude interruption ' + plan + ' only permits reconciliation supported by evidence', () => {
    const { storage, room } = setup(plan)
    reach(room, 'interrupted_needs_review', 'claude')
    const reopened = createRoomPort(storage)
    assert.equal(task(reopened).canResume, hasProof)
    assert.equal(events(reopened, 'dispatch', 'claude').length, 1)
    assert.equal(events(reopened, 'artifact', 'claude').length, Number(hasProof))
    assert.equal(events(reopened, 'receipt', 'claude').length, 0)
    assert.equal(events(reopened, 'dispatch', 'codex').length, 0)
    const prefix = structuredClone(snapshot(reopened).events)
    action(reopened, 'resume')
    samePrefix(reopened, prefix)
    if (hasProof) {
      reach(reopened, 'completed')
      assertThreeExecutions(reopened)
    } else {
      assert.deepEqual(snapshot(reopened).events, prefix)
      action(reopened, 'abort')
      assert.equal(task(reopened).status, 'aborted')
      assert.equal(events(reopened, 'artifact', 'claude').length, 0)
    }
  })
}

for (const verdict of ['approve', 'reject']) {
  test('reopen pending decision preserves Yan’s authority to ' + verdict, () => {
    const { room, storage } = setup('decision')
    reach(room, 'awaiting_decision')
    assert.equal(events(room, 'dispatch', 'claude').length, 0)
    const restored = createRoomPort(storage)
    assert.equal(task(restored).status, 'interrupted_needs_review')
    action(restored, 'resume')
    reach(restored, 'awaiting_decision')
    assert.equal(events(restored, 'dispatch', 'claude').length, 0)
    action(restored, verdict)
    const [decision] = events(restored, 'decision')
    assert.equal(decision.actor, 'yan')
    assert.equal(decision.approved, verdict === 'approve')
    assert.ok(decision.refs.includes(events(restored, 'decision_required')[0].event_id))
    for (const replacement of [undefined, !decision.approved, String(decision.approved)]) {
      const damaged = structuredClone(snapshot(restored).events)
      const row = damaged.find(e => e.event_id === decision.event_id)
      if (replacement === undefined) delete row.approved
      else row.approved = replacement
      assert.throws(() => replay(damaged))
    }
    if (verdict === 'approve') {
      reach(restored, 'completed')
      assertThreeExecutions(restored)
    } else {
      assert.equal(task(restored).status, 'aborted')
      assert.equal(events(restored, 'dispatch', 'claude').length, 0)
    }
  })
}

test('failed commit leaves intent intact; reopening after failed artifact persistence is uncertain', () => {
  const { room, storage } = setup()
  reach(room, 'dispatched', 'neon')
  const before = structuredClone(snapshot(room))
  const bytes = [...storage.saved.entries()]
  let notifications = 0
  room.subscribe(() => notifications++)
  storage.fail = true
  assert.throws(() => action(room, 'tick'))
  assert.equal(notifications, 0)
  assert.deepEqual(snapshot(room), before)
  assert.deepEqual([...storage.saved.entries()], bytes)
  storage.fail = false
  assert.throws(() => action(room, 'tick'), 'A failed writer must remain stopped after storage recovers')
  assert.equal(notifications, 0)
  assert.deepEqual([...storage.saved.entries()], bytes)
  const restored = createRoomPort(storage)
  assert.equal(task(restored).status, 'interrupted_needs_review')
  assert.equal(task(restored).canResume, false)
  assert.equal(events(restored, 'artifact').length, 0)
})

test('disconnect after a durable result retains pinned selection and cannot re-execute the dispatch', () => {
  const { room, storage } = setup()
  reach(room, 'executed', 'claude')
  const pinned = structuredClone(events(room, 'dispatch', 'claude')[0])
  const artifact = structuredClone(events(room, 'artifact', 'claude')[0])
  action(room, 'disconnect')
  const restored = createRoomPort(storage)
  assert.equal(task(restored).status, 'interrupted_needs_review')
  const alternate = catalog.claude.find(c => c.id !== pinned.choice.id)
  select(restored, 'claude', alternate)
  action(restored, 'resume')
  reach(restored, 'completed')
  assert.deepEqual(events(restored, 'dispatch', 'claude'), [pinned])
  assert.deepEqual(events(restored, 'artifact', 'claude'), [artifact])
  assert.deepEqual(events(restored, 'receipt', 'claude')[0].choice, pinned.choice)
})

test('changing a selection after dispatch never substitutes the in-flight model or tier', () => {
  const { room } = setup()
  reach(room, 'dispatched', 'neon')
  const pinned = structuredClone(events(room, 'dispatch', 'neon')[0].choice)
  const changed = catalog.neon.find(c => c.model !== pinned.model)
  select(room, 'neon', changed)
  reach(room, 'completed')
  assert.deepEqual(events(room, 'artifact', 'neon')[0].choice, pinned)
  assert.deepEqual(events(room, 'receipt', 'neon')[0].choice, pinned)
  assert.deepEqual(snapshot(room).selections.neon, changed)
  start(room)
  reach(room, 'dispatched', 'neon')
  assert.deepEqual(events(room, 'dispatch', 'neon')[0].choice, changed)
})

test('availability lost after dispatch produces an uncertain result and no execution or fallback', () => {
  const { room } = setup()
  reach(room, 'dispatched', 'claude')
  room.dispatch({ type: 'condition', agent: 'claude', scenario: 'unavailable' })
  reach(room, 'interrupted_needs_review')
  assert.equal(task(room).canResume, false)
  room.dispatch({ type: 'condition', agent: 'claude', scenario: 'ready' })
  const stopped = structuredClone(snapshot(room))
  action(room, 'resume')
  action(room, 'tick')
  assert.deepEqual(snapshot(room), stopped)
  assert.equal(events(room, 'dispatch', 'claude').length, 1)
  assert.equal(events(room, 'artifact', 'claude').length, 0)
})

for (const mode of ['unavailable', 'unsafe']) {
  for (const phase of ['ready', 'dispatched']) {
    test('a transient ' + mode + ' condition during ' + phase + ' latches before the next timer tick', () => {
      const { room, storage } = setup()
      reach(room, phase, 'claude')
      const before = seq(room)
      const taskId = task(room).id
      const intent = phase === 'dispatched'
      const status = intent ? 'interrupted_needs_review' : 'blocked'
      room.dispatch({ type: 'condition', agent: 'claude', scenario: mode })
      assert.equal(task(room).status, status, 'Changing the condition itself must freeze the seat')
      room.dispatch({ type: 'condition', agent: 'claude', scenario: 'ready' })
      assert.equal(task(room).status, status)
      assert.equal(task(room).canResume, !intent)
      const stopped = structuredClone(snapshot(room))
      room.dispatch({ type: 'tick', taskId, expectSeq: before })
      action(room, 'tick')
      assert.deepEqual(snapshot(room), stopped)
      assert.equal(events(room, 'dispatch', 'claude').length, Number(intent))
      assert.equal(events(room, 'artifact', 'claude').length, 0)
      const reopened = createRoomPort(storage)
      assert.equal(task(reopened).status, 'interrupted_needs_review')
      assert.equal(action(reopened, 'resume'), !intent)
      if (intent) {
        assert.equal(events(reopened, 'artifact', 'claude').length, 0)
        assert.equal(events(reopened, 'dispatch', 'codex').length, 0)
      } else {
        reach(reopened, 'completed')
        assertThreeExecutions(reopened)
      }
    })
  }
}

for (const plan of ['decision', 'lost_receipt']) {
  test('retiring a selected combination preserves completed ' + plan + ' history and blocks new dispatch', () => {
    const { storage, room } = setup(plan)
    reach(room, plan === 'decision' ? 'awaiting_decision' : 'interrupted_needs_review', 'claude')
    action(room, plan === 'decision' ? 'approve' : 'resume')
    reach(room, 'completed')
    const before = structuredClone(snapshot(room))
    const choices = catalog.claude
    try {
      catalog.claude = choices.filter(c => c.id !== selections.claude.id)
      const reopened = createRoomPort(storage)
      assert.deepEqual(snapshot(reopened), before)
      assert.deepEqual(replay(before.events), before)
      assert.equal(events(reopened, 'artifact', 'claude')[0].attachments[0].text,
        events(room, 'artifact', 'claude')[0].attachments[0].text)
      start(reopened)
      reach(reopened, 'blocked', 'claude')
      assert.equal(events(reopened, 'dispatch', 'claude').length, 0)
      assert.deepEqual(snapshot(reopened).selections.claude, selections.claude)
      samePrefix(reopened, before.events)
    } finally {
      catalog.claude = choices
    }
  })
}

test('a stale writer cannot overwrite the durable interruption written by a reopened room', () => {
  const { room: stale, storage } = setup()
  reach(stale, 'dispatched', 'claude')
  const reopened = createRoomPort(storage)
  const reviewed = structuredClone(snapshot(reopened))
  assert.throws(() => action(stale, 'tick'))
  assert.deepEqual(snapshot(createRoomPort(storage)), reviewed)
  assert.equal(events(reopened, 'artifact', 'claude').length, 0)
})

test('corrupt persisted content fails closed and is preserved for inspection', () => {
  const { storage } = setup()
  const [[key]] = storage.saved
  for (const invalid of ['{', '{"events":[{"kind":"receipt"}]}']) {
    storage.saved.set(key, invalid)
    assert.throws(() => createRoomPort(storage))
    assert.equal(storage.saved.get(key), invalid)
  }
})

test('replay rejects duplicate records, missing execution and corrupted links or persisted original', () => {
  const { room } = setup()
  reach(room, 'completed')
  const records = snapshot(room).events
  for (const change of [
    rows => rows.push(structuredClone(rows.at(-1))),
    rows => rows.splice(rows.findIndex(e => e.kind === 'artifact'), 1),
    rows => { rows.find(e => e.kind === 'handoff').handoff_refs = ['missing-event'] },
    rows => { rows.find(e => e.kind === 'original').text += 'tampered' },
    rows => { rows.find(e => e.kind === 'artifact').attachments[0].text += 'tampered' },
    rows => { rows.find(e => e.kind === 'receipt').op_id = 'wrong-operation' },
  ]) {
    const fake = structuredClone(records)
    change(fake)
    assert.throws(() => replay(fake))
  }
})

test('exported originals, pinned choices and attachment contents stay immutable across the next commit and restart', () => {
  const {room,storage} = setup()
  reach(room,'executed','neon')
  const history = structuredClone(room.export().events)
  assert.throws(() => { events(room,'original')[0].text = 'changed' }, TypeError)
  assert.throws(() => { events(room,'artifact')[0].attachments[0].text = 'changed' }, TypeError)
  assert.throws(() => { room.export().selections.neon.tier = 'changed' }, TypeError)
  assert.ok(action(room,'abort'))
  const reopened = createRoomPort(storage)
  samePrefix(reopened,history)
  assert.throws(() => { events(reopened,'artifact')[0].refs.push('changed') }, TypeError)
})

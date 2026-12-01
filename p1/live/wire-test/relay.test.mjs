import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRoom } from '../room.mjs'
import { createRelayFixture, fixtureSelections } from './relay-fixture.mjs'

const seats = ['neon', 'claude', 'codex']
const original = '  只用合成材料整理需求。\n第二行含 “引号”、@ 和尾随空格。  '
const mode = 'protocol-fixture'

async function openTestRoom(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ai-room-wire-'))
  const fixture = createRelayFixture(options)
  let room = await openRoom({ directory, mode, providers: fixture.providers })
  t.after(async () => {
    await room.close()
    await rm(directory, { recursive: true, force: true })
  })
  return {
    fixture, get room() { return room },
    async reopen() {
      await room.close()
      room = await openRoom({ directory, mode, providers: fixture.providers })
      return room.snapshot()
    },
  }
}

async function act(room, cmd) {
  const { revision } = await room.snapshot()
  return room.dispatch({ ...cmd, revision })
}

async function chooseAndStart(room) {
  for (const seat of seats) await act(room, { type: 'select', seat, ...fixtureSelections[seat] })
  await act(room, { type: 'start', text: original })
  await room.whenIdle()
  return room.snapshot()
}

const deliveredInput = record => record.payload

test('one task traverses all three seats with every handoff delivered', async t => {
  const testRoom = await openTestRoom(t)
  const state = await chooseAndStart(testRoom.room)
  assert.equal(state.task?.state, 'completed', state.task?.reason)
  const { trace } = testRoom.fixture
  const byKind = kind => state.events.filter(event => event.kind === kind)
  assert.deepEqual(trace.map(record => record.seat), seats)
  assert.equal(new Set(trace.map(record => record.opId)).size, 3)
  assert.deepEqual(byKind('original').map(event => event.text), [original])
  assert.equal(byKind('dispatch').length, 3)
  assert.equal(byKind('handoff').length, 2)
  assert.equal(byKind('receipt').length, 3)
  assert.equal(byKind('complete').length, 1)
  const artifacts = byKind('artifact')
  assert.deepEqual(artifacts.map(event => event.seat), seats)
  for (const [index, record] of trace.entries()) {
    const input = JSON.parse(deliveredInput(record))
    assert.equal(input.taskId, state.task.id)
    assert.equal(input.operationId, record.opId)
    assert.equal(input.original, original)
    assert.deepEqual(input.handoffs.map(item => item.seat), seats.slice(0, index))
    assert.deepEqual(input.handoffs.map(item => item.text), artifacts.slice(0, index).map(event => event.text))
    for (const item of input.handoffs) assert.ok(item.eventId && item.opId)
    assert.deepEqual(record.selection, fixtureSelections[record.seat])
  }
  const restored = await testRoom.reopen()
  assert.deepEqual(restored.events, state.events)
  assert.deepEqual(restored.selections, fixtureSelections)
  assert.deepEqual(trace.map(record => record.seat), seats)
})

for (const seat of seats) {
  test('missing ' + seat + ' terminal receipt survives reopen without another dispatch', async t => {
    const testRoom = await openTestRoom(t, { disconnectAt: seat })
    const state = await chooseAndStart(testRoom.room)
    const index = seats.indexOf(seat)
    const trace = testRoom.fixture.trace
    assert.deepEqual(trace.map(record => record.seat), seats.slice(0, index + 1))
    assert.equal(state.task?.state, 'interrupted_needs_review')
    assert.deepEqual(state.events.filter(e => e.kind === 'artifact').map(e => e.seat), seats.slice(0, index))
    const restored = await testRoom.reopen()
    assert.equal(restored.task?.state, 'interrupted_needs_review')
    assert.deepEqual(restored.selections, fixtureSelections)
    assert.deepEqual(restored.events.filter(e => e.kind === 'original').map(e => e.text), [original])
    await assert.rejects(() => act(testRoom.room, { type: 'continue' }))
    await testRoom.room.whenIdle()
    assert.deepEqual(trace.map(record => record.seat), seats.slice(0, index + 1))
  })
}

test('after saving the Neon handoff, reopen waits and resumes only the next unsubmitted operation', {timeout: 3000}, async t => {
  const testRoom = await openTestRoom(t)
  const { providers, trace } = testRoom.fixture
  const arrived = Promise.withResolvers()
  const resumeProbe = Promise.withResolvers()
  const inspectClaude = providers.claude.inspect
  let held = false
  providers.claude.inspect = async input => {
    if (!held && trace.some(record => record.seat === 'neon')) {
      held = true
      arrived.resolve()
      await resumeProbe.promise
    }
    return inspectClaude(input)
  }
  t.after(() => resumeProbe.resolve())
  for (const seat of seats) await act(testRoom.room, { type: 'select', seat, ...fixtureSelections[seat] })
  await act(testRoom.room, { type: 'start', text: original })
  await arrived.promise
  const stopped = await testRoom.room.disconnect()
  resumeProbe.resolve()
  assert.equal(stopped.task.seat, 'claude')
  assert.equal(stopped.task.state, 'interrupted_needs_review')
  assert.equal(stopped.task.opId, null)
  const saved = stopped.events.filter(event => ['artifact', 'receipt','handoff'].includes(event.kind))
  assert.deepEqual(saved.map(event => event.kind), ['artifact','receipt','handoff'])
  const restored = await testRoom.reopen()
  assert.deepEqual(trace.map(record => record.seat), ['neon'])
  assert.deepEqual(restored.events.filter(event => ['artifact','receipt','handoff'].includes(event.kind)), saved)
  await act(testRoom.room, { type: 'continue' })
  await testRoom.room.whenIdle()
  const final = await testRoom.room.snapshot()
  assert.equal(final.task.id, stopped.task.id)
  assert.equal(final.task.state, 'completed')
  assert.deepEqual(trace.map(record => record.seat), seats)
  assert.equal(JSON.parse(deliveredInput(trace[1])).handoffs[0].text, saved[0].text)
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectMockPackets, mockPackets, readMockSessionSelection, reviewMockReceipt } from './receipt.ts'

const parent = { opId: 'task-1-main', modelId: 'claude-opus-5-5', effort: 'high' }
const child = { opId: 'task-1-proof', modelId: 'claude-sonnet-4-6', effort: 'medium' }

test('each operation compares its observation with its own assignment', () => {
  const mixed = [...mockPackets(parent, 'ready'), ...mockPackets(child, 'ready')]
  for (const op of [parent, child]) {
    const result = inspectMockPackets(op, mixed)
    assert.deepEqual([result.confirmed, result.observedModel, result.observedEffort], [true, op.modelId, op.effort])
  }
  assert.equal(inspectMockPackets(child, mockPackets(parent, 'ready')).confirmed, false)
})

test('a different requested child model is allowed but a reported replacement of that child is blocked', () => {
  const switched = mockPackets(child, 'post_reroute')
  const contradictory = [...mockPackets(child, 'ready'), ...switched]
  assert.equal(inspectMockPackets(child, contradictory).confirmed, false)
  assert.equal(inspectMockPackets(parent, [...switched, ...mockPackets(parent, 'ready')]).confirmed, true)
})

test('missing or lower returned effort is distinct from the original selected effort', () => {
  for (const [scenario, effort] of [['post_unknown', null], ['post_downgrade', 'medium']]) {
    const r = reviewMockReceipt(parent, scenario)
    assert.deepEqual([r.confirmed, r.observedModel, r.observedEffort], [false, parent.modelId, effort])
  }
  const [observation, terminal] = mockPackets(parent, 'ready')
  for (const packets of [[terminal], [observation], []]) assert.equal(inspectMockPackets(parent, packets).confirmed, false)
})

test('foreign native linkage and error results cannot acknowledge a local operation', () => {
  for (const patch of [{ session_id: 'other' }, { user_message_uuid: 'other' },
    { is_error: true }, { subtype: 'error_during_execution' }, { type: 'assistant' }]) {
    const packets = mockPackets(parent, 'ready')
    Object.assign(packets[1].event.message, patch)
    assert.equal(inspectMockPackets(parent, packets).confirmed, false)
  }
})

test('ordinary completion can rely on a verified selection for that operation without inventing returned effort', () => {
  const before = { operationId: child.opId, effectiveModel: child.modelId, effectiveEffort: child.effort }
  const r = reviewMockReceipt(child, 'ready_session_only', before)
  assert.deepEqual([r.confirmed, r.basis, r.observedModel, r.observedEffort], [true, 'session_preflight', null, null])
  for (const patch of [{ operationId: parent.opId }, { effectiveModel: parent.modelId }, { effectiveEffort: null }]) {
    assert.equal(reviewMockReceipt(child, 'ready_session_only', { ...before, ...patch }).confirmed, false)
  }
  for (const mode of ['post_reroute', 'post_downgrade', 'post_unknown']) {
    assert.equal(reviewMockReceipt(child, mode, before).confirmed, false)
  }
  assert.equal(inspectMockPackets(child, [], before).confirmed, false)
})

test('a late observation cannot validate an already unknown result; duplicate terminal is idempotent', () => {
  const [observation, terminal] = mockPackets(parent, 'ready')
  assert.equal(inspectMockPackets(parent, [terminal, observation]).confirmed, false)
  assert.equal(inspectMockPackets(parent, [observation, terminal, terminal]).confirmed, true)
})

test('the mock selection readback never substitutes a requested value or a parent observation', () => {
  const sample = { operationId: parent.opId, statusLine: { model: { id: parent.modelId }, effort: { level: 'medium' } } }
  assert.deepEqual(readMockSessionSelection(parent.opId, sample), { effectiveModel: parent.modelId, effectiveEffort: 'medium' })
  assert.deepEqual(readMockSessionSelection(child.opId, sample), { effectiveModel: null, effectiveEffort: null })
  for (const effort of [{}, { level: 'auto' }, { level: 'unsupported' }]) {
    assert.equal(readMockSessionSelection(parent.opId, { ...sample, statusLine: { model: sample.statusLine.model, effort } }).effectiveEffort, null)
  }
})

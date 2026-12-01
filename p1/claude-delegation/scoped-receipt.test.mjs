import assert from 'node:assert/strict'
import test from 'node:test'
import { assessChildReceipt, isChildReceiptPacket } from './scoped-receipt.ts'

const child = { provider:'codex', taskId:'child-A', sessionId:'root-session', operationId:'op-2', threadId:'worker-2', turnId:'turn-2' }
const target = { modelId:'fixture-codex-specific', effort:'high' }
const completed = { kind:'child_result', status:'completed', binding:child, ...target }
const summary = { kind:'model_summary', binding:child, models:[target.modelId, 'fixture-other-model'] }
const assess = packets => assessChildReceipt(child, target, packets)

test('a summary never confirms a child and does not invalidate a scoped child result', () => {
  for (const packets of [[summary], [summary, {kind:'progress', binding:child, ...target}]]) {
    const r = assess(packets)
    assert.deepEqual([r.confirmed, r.observedModel, r.observedEffort], [false, null, null])
  }
  for (const packets of [[summary, completed], [completed, summary], [completed, completed]]) {
    assert.equal(assess(packets).confirmed, true)
  }
})

test('a shared root session or copied history cannot substitute for a child or turn identifier', () => {
  for (const key of Object.keys(child)) {
    const foreign = { ...completed, binding:{...child, [key]:'foreign'} }
    assert.equal(assess([foreign]).confirmed, false, key)
    assert.equal(assess([foreign, completed]).confirmed, true, key)
    assert.equal(assessChildReceipt({...child, [key]:''}, target, [completed]).confirmed, false, key)
  }
  assert.equal(assess([{...completed, kind:'branch'}]).confirmed, false)
  assert.equal(assess([{...completed, kind:'progress'}]).confirmed, false)
  for (const kind of ['branch','model_summary']) {
    assert.match(assess([{...completed, kind, binding:{...child, threadId:'fork'}}]).reason, /其他会话/)
  }
})

test('a substituted model or a reported tier mismatch stops only the operation identified in the event', () => {
  const replacement = { ...completed, kind:'replacement', modelId:'fixture-alternate' }
  for (const event of [replacement, {...completed, effort:'low'}, {...completed, modelId:'family'}]) {
    assert.equal(assess([completed, event]).confirmed, false)
    assert.equal(assess([event, completed]).confirmed, false)
    assert.equal(assess([completed, {...event, binding:{...child, taskId:'sibling'}}]).confirmed, true)
  }
})

test('unreported values are never filled with parent, selected, or aggregate model data', () => {
  for (const patch of [{effort:undefined}, {modelId:undefined}, {modelId:'  '}, {effort:'auto'}]) {
    assert.equal(assess([summary, {...completed, ...patch}]).confirmed, false)
  }
  assert.equal(assess([]).confirmed, false)
})

test('a configuration echo, running operation, or failed or cancelled operation cannot settle a child', () => {
  for (const status of [undefined, 'running', 'cancelled', 'failed']) {
    const r = assess([{...completed, status}])
    assert.deepEqual([r.confirmed, r.observedModel, r.observedEffort], [false, null, null])
  }
  for (const patch of [{modelId:'opus'}, {modelId:'pro'}, {modelId:'inherit'}, {effort:'auto'}, {effort:'default'}]) {
    assert.equal(assessChildReceipt(child, {...target, ...patch}, [{...completed, ...patch}]).confirmed, false)
  }
})

test('stored packets need safely renderable bindings, summaries and terminal states', () => {
  assert.equal(isChildReceiptPacket(completed), true)
  assert.equal(isChildReceiptPacket(summary), true)
  for (const patch of [{binding:null}, {binding:{...child, turnId:[]}}, {kind:'unknown'}, {models:'wrong'},
    {models:[{}]}, {status:'unrecognized'}, {effort:7}]) {
    assert.equal(isChildReceiptPacket({...completed, ...patch}), false)
  }
})

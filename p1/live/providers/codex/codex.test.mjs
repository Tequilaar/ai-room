import test from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {inspect,attachCodex} from './index.mjs'
import {createCodexFixture} from './fixture.mjs'

const input = {operationId:'fixture-task/codex',selection:{model:'fixture-model',effort:'high'},text:'合成消息'}
const starts = peer => peer.trace.filter(frame => frame.method==='turn/start')

test('a status check before manual selection lists the catalog without selecting a default or starting a turn',async t=>{
  const peer = createCodexFixture()
  t.after(peer.close)
  const result = await peer.session.readSessionStatus()
  assert.equal(result.facts.requestedSelection,null)
  assert.equal(result.facts.selectedModelInCatalog,null)
  assert.equal(result.facts.autoReloadEnabled,null)
  assert.equal(result.facts.catalog.some(row=>row.model==='fixture-model' && row.efforts.includes('high')),true)
  assert.equal(result.state,'blocked')
  assert.deepEqual(peer.trace.map(frame=>frame.method),['initialize','initialized','account/read','account/rateLimits/read','model/list'])
})

test('ordinary provider entry accepts only observed evidence; zero server methods are submitted',async t=>{
  const readable=new PassThrough(), writable=new PassThrough()
  const session=attachCodex({readable,writable})
  t.after(()=>session.close())
  assert.equal((await inspect({selection:null})).code,'selection_required')
  const result=await session.dispatch({...input, ready:true, synthetic:true, credits:false})
  assert.equal(result.code,'subscription_guard_unverified')
  assert.equal(result.facts.subscriptionObserved,false)
  assert.equal(writable.readableLength,0)
})
for (const mode of ['success','duplicate','early_receipts']) {
  test('matches only the original asynchronous thread/turn; '+mode,async t=>{
    const peer=createCodexFixture({mode,reply:'完成 🐈'})
    t.after(peer.close)
    const result=await peer.session.dispatch(input)
    assert.equal(result.state,'completed'); assert.equal(result.text,'完成 🐈')
    assert.equal(result.model,input.selection.model)
    assert.equal(result.selectionEvidence,'thread_start_response_and_turn_request')
    assert.deepEqual(starts(peer).map(frame=>[frame.params.threadId, frame.params.effort]),[[result.threadId,'high']])
    assert.equal((await peer.session.dispatch(input)).turnId,result.turnId)
    assert.equal(starts(peer).length,1)
  })
}
for (const mode of ['rerouted','retry','quota','conflict']) {
  test('never releases text on '+mode, async t=>{
    const peer=createCodexFixture({mode});t.after(peer.close)
    const r=await peer.session.dispatch(input)
    assert.equal(r.state,'interrupted_needs_review')
    assert.equal(r.text,undefined)
    assert.equal(starts(peer).length,1)
    assert.equal((await peer.session.reconcile(input.operationId)).state,'interrupted_needs_review')
  })
}
test('thread/start mismatch stops before turn/start',async t=>{
  const peer=createCodexFixture({mode:'lower_effort'});t.after(peer.close)
  assert.equal((await peer.session.dispatch(input)).code,'thread_selection_mismatch')
  assert.equal(starts(peer).length,0)
})
test('concurrent duplicate, conflicting operation and second active turn never resend',async t=>{
  const peer=createCodexFixture({delayMs:5});t.after(peer.close)
  const first=peer.session.dispatch(input)
  assert.equal((await peer.session.dispatch(input)).code,'already_claimed')
  assert.equal((await peer.session.dispatch({...input,text:'changed'})).code,'operation_conflict')
  assert.equal((await peer.session.dispatch({...input,operationId:'second'})).code,'busy')
  assert.equal((await first).state,'completed');assert.equal(starts(peer).length,1)
})
for(const mode of ['disconnect','unknown_submit']) {
  test('reopen and only read the original identifiers; '+mode,async t=>{
    const journal=new Map()
    const first=createCodexFixture({mode,journal});t.after(first.close)
    const r=await first.session.dispatch(input)
    assert.equal(r.state,'interrupted_needs_review');assert.equal(starts(first).length,1)
    const second=createCodexFixture({journal});t.after(second.close)
    assert.equal((await second.session.dispatch(input)).code,r.code)
    assert.equal(second.trace.length,0)
    const recovered=await second.session.reconcile(input.operationId)
    assert.equal(recovered.state,'interrupted_needs_review')
    if(mode==='disconnect') {
      assert.equal(recovered.code,'original_terminal_found')
      assert.equal(recovered.candidateText,'fixture-codex-accepted')
      assert.deepEqual(second.trace.map(frame=>frame.method),['initialize','initialized','thread/read'])
    } else {
      assert.equal(recovered.code,'original_turn_unresolved')
      assert.equal(second.trace.length,0)
    }
    assert.equal(starts(second).length,0)
  })
}
test('consented protocol read returns only projected status, never unlocks a turn or consumes credits',async t=>{
  const peer=createCodexFixture();t.after(peer.close)
  const report=await peer.session.readSessionStatus(input)
  assert.equal(report.state,'blocked')
  assert.equal(report.facts.plan,'pro')
  assert.equal(report.facts.selectedEffortInCatalog,true)
  assert.equal(report.facts.hasCredits,true)
  assert.equal(report.facts.subscriptionObserved,false)
  assert.equal(report.facts.observationSource,'in_memory_fixture')
  assert.doesNotMatch(JSON.stringify(report),/synthetic@example|synthetic-private|fixture-private/)
  assert.deepEqual(peer.trace.map(frame=>frame.method),
    ['initialize','initialized','account/read','account/rateLimits/read','model/list'])
  assert.deepEqual(peer.trace[2].params,{refreshToken:false})
  assert.deepEqual(peer.trace[3].params,{excludeResetCreditDetails:true})
})
for (const state of ['completed','blocked','interrupted_needs_review']) {
  test('cross-source '+state+' records are neither returned nor looked up',async t=>{
    const journal=new Map()
    const fixture=createCodexFixture({journal})
    const readable=new PassThrough(), writable=new PassThrough()
    const attached=attachCodex({readable,writable,journal})
    t.after(()=>{ fixture.close(); attached.close() })
    const record = {operationId:input.operationId, provider:'codex', state, threadId:'original-thread',
      turnId:'original-turn', text:'must-not-cross-sources', candidateText:'also-private'}
    const expected = {provider:'codex',state:'interrupted_needs_review',code:'source_mismatch'}
    journal.set(input.operationId,{...record,source:'in_memory_fixture'})
    assert.deepEqual(await attached.reconcile(input.operationId),expected)
    assert.equal(writable.readableLength,0)
    journal.set(input.operationId,{...record,source:'codex_app_server'})
    assert.deepEqual(await fixture.session.reconcile(input.operationId),expected)
    assert.equal(fixture.trace.length,0)
  })
}

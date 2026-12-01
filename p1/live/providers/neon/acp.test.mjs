import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runFixture, SYNTHETIC_PROMPT } from '../../../neon/probe.mjs'
import { runAcpTurn } from './acp.mjs'
import { createFixturePeer } from './fixture-peer.mjs'
import { inspect, dispatch } from './index.mjs'

const baseline = JSON.parse(await readFile(new URL('../../../neon/fixtures/happy.json', import.meta.url)))
const selection = { model: baseline.selection.model, effort: baseline.selection.variant }
function run(peer, overrides = {}) {
  return runAcpTurn({ readable: peer.readable, writable: peer.writable, selection,
    text: SYNTHETIC_PROMPT, cwd: '/synthetic/ai-room', timeoutMs: 200, ...overrides })
}
const prompts = peer => peer.requests.filter(frame => frame.method === 'session/prompt')
const textUpdate = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })

test('byte transport matches the accepted Neon probe and attributes only same-session config', async () => {
  const prior = runFixture(baseline)
  const peer = createFixturePeer({ selection })
  const result = await run(peer)
  assert.equal(prior.status,'completed')
  assert.equal(result.status,prior.status)
  assert.equal(result.text,prior.text)
  assert.deepEqual(peer.requests.map(f => f.method),prior.sent.map(f => f.method))
  assert.deepEqual(prompts(peer)[0].params,{sessionId:peer.sessionId,prompt:[{type:'text',text:SYNTHETIC_PROMPT}]})
  assert.deepEqual(result.sessionSelection,{...selection,source:'acp_session_config_before_prompt'})
  assert.equal(result.responseModel,null)
  assert.equal(result.responseEffort,null)
  assert.deepEqual(peer.requests[0].params.clientCapabilities.fs,{ readTextFile:false,writeTextFile:false })
  assert.equal(peer.requests[0].params.clientCapabilities.terminal,false)
  assert.deepEqual(peer.requests[1].params.mcpServers,[])
})

test('applies only the explicit model then effort, checking the full config after each change',async () => {
  const peer=createFixturePeer({selection,initialSelection:{model:'old-model',effort:'old-effort'}})
  const result=await run(peer)
  assert.equal(result.status,'completed')
  assert.deepEqual(peer.requests.filter(f=>f.method==='session/set_config_option').map(f=>[f.params.configId,f.params.value]),
    [['model',selection.model],['reasoning',selection.effort]])
  const unavailable=createFixturePeer({selection:{model:'another-model',effort:'another-effort'}})
  assert.equal((await run(unavailable)).reason,'selection_unavailable')
  assert.equal(prompts(unavailable).length,0)
})

test('fragmented multibyte content and duplicate terminal receipts commit only one result',async () => {
  const peer=createFixturePeer({selection,onPrompt(msg,p){
    const packet=Buffer.from(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:p.sessionId,update:textUpdate('需求✓')}})+'\n')
    for (const byte of packet) p.readable.write(Buffer.from([byte]))
    p.respond(msg.id,{stopReason:'end_turn'})
    p.respond(msg.id,{stopReason:'end_turn'})
  }})
  const result=await run(peer)
  assert.equal(result.status,'completed')
  assert.equal(result.text,'需求✓')
  assert.equal(prompts(peer).length,1)
})

test('disconnect after partial output withholds it and never resends',async () => {
  const peer=createFixturePeer({selection,onPrompt(msg,p){p.notify(textUpdate('part')); p.disconnect()}})
  const result=await run(peer)
  assert.equal(result.status,'unknown_submission')
  assert.equal(result.text,'')
  assert.equal(prompts(peer).length,1)
})

test('timeout sends one cancel; no acknowledgement keeps the result unknown',async () => {
  const peer=createFixturePeer({selection,onPrompt(){}})
  const result=await run(peer,{timeoutMs:25})
  assert.equal(result.status,'unknown_submission')
  assert.equal(result.reason,'timeout')
  assert.equal(prompts(peer).length,1)
  assert.equal(peer.requests.filter(f=>f.method==='session/cancel').length,1)
  peer.respond(prompts(peer)[0].id,{stopReason:'end_turn'})
  assert.equal(result.text,'')
})

test('only the matching prompt cancellation replies confirm the local agent stop',async () => {
  const peer=createFixturePeer({selection,onPrompt(msg,p){
    p.notify(textUpdate('wrong task'),'other-session')
    setImmediate(()=>p.respond(msg.id,{stopReason:'cancelled'}))
  }})
  const result=await run(peer)
  assert.equal(result.status,'stopped')
  assert.equal(result.reason,'uncorrelated_update:acp_cancelled')
  assert.equal(result.text,'')
  assert.equal(prompts(peer).length,1)
})

test('non-consenting client denies tool calls and interrupts announced substitutions',async t => {
  for (const kind of ['session/request_permission','fs/read_text_file','config_option_update']) {
    await t.test(kind,async () => {
      const peer=createFixturePeer({selection,onPrompt(msg,p){
        if (kind==='config_option_update') p.notify({sessionUpdate:kind,configOptions:[]})
        else p.publish({id:'agent-request',method:kind,params:{sessionId:p.sessionId}})
        setImmediate(()=>p.respond(msg.id,{stopReason:'cancelled'}))
      }})
      const result=await run(peer)
      assert.equal(result.status,'stopped')
      assert.equal(result.text,'')
      assert.equal(prompts(peer).length,1)
      if (kind!=='config_option_update') {
        const denied=peer.requests.find(f=>f.id==='agent-request')
        assert.ok(denied.error?.code===-32601||denied.result?.outcome?.outcome==='cancelled')
      }
    })
  }
})

test('real entry blocks before opening a transport even with a complete synthetic evidence object',async()=>{
  for(const s of [null,{model:'default',effort:'auto'},selection]){
    const state=await inspect({selection:s})
    assert.equal(state.provider,'neon')
    assert.equal(state.state,'blocked')
    assert.equal(state.facts.acpSubscriptionRoute,null)
    let opened=false
    const receipt=await dispatch({selection:s,evidence:baseline.evidence,openTransport(){opened=true}})
    assert.equal(receipt.state,'blocked')
    assert.equal(opened,false)
  }
})

test('one transport cannot be claimed concurrently or reused after interrupted submission',async () => {
  const peer=createFixturePeer({selection,onPrompt(msg,p){ setImmediate(()=>p.disconnect()) }})
  const first=run(peer)
  assert.equal((await run(peer)).reason,'transport_already_claimed')
  assert.equal((await first).status,'unknown_submission')
  assert.equal((await run(peer)).reason,'transport_already_claimed')
  assert.equal(prompts(peer).length,1)
})

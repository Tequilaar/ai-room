import test from 'node:test'
import assert from 'node:assert/strict'
import { duplexPair } from 'node:stream'
import { inspectUsageOutput } from './stream-output.mjs'
import { readStatusAuth } from './signals.mjs'

const sessionId = 'synthetic-session'
const inputUuid = 'synthetic-local-usage'
const model = 'claude-sonnet-5-5'
const binding = {sessionId,inputUuid,model}
const init = {type:'system',subtype:'init',session_id:sessionId,claude_code_version:'2.1.317',
  model,apiKeySource:'none',tools:[],mcp_servers:[],fast_mode_state:'off'}
const report = {type:'assistant',session_id:sessionId,user_message_uuid:inputUuid,parent_tool_use_id:null,
  message:{content:[{type:'text',text:'示例账户和组织，不可回显'}]},
  usage_report:{session:{total_cost_usd:0},rate_limits:{limits:[],extra_usage:{is_enabled:false}}}}
const result = {type:'result',session_id:sessionId,user_message_uuid:inputUuid,subtype:'success',is_error:false}
const jsonl = frames => Buffer.from(frames.map(frame => JSON.stringify(frame)).join('\r\n')+'\r\n')

function fixture(t, options = {}) {
  const [app,peer] = duplexPair()
  let outbound = 0
  peer.on('data',chunk => { outbound += chunk.byteLength })
  t.after(() => {
    app.destroy()
    peer.destroy()
    assert.equal(outbound,0,'status observer wrote to the native peer')
  })
  return { app, peer, observed: inspectUsageOutput(app,{...binding,...options}) }
}

test('bound status output crosses a duplex byte stream without any input or account text disclosure', async t => {
  const {peer,observed} = fixture(t)
  const bytes=jsonl([init,report,result])
  const split=bytes.indexOf(Buffer.from('示例'))+1
  peer.write(bytes.subarray(0,split))
  peer.write(bytes.subarray(split))
  const data = await observed
  assert.equal(data.state,'observed')
  assert.equal(data.startup.fastMode,'off')
  assert.equal(data.usage.creditsEnabled,false)
  assert.equal(data.dispatchAllowed,false)
  assert.equal(data.freshness,null)
  assert.doesNotMatch(JSON.stringify(data),/示例账户/)
})

test('a saved Console key on the active route is rejected even alongside an old positive usage report', async t => {
  const {peer,observed} = fixture(t)
  peer.end(jsonl([{...init,apiKeySource:'/login managed key'},report,result]))
  const outcome = await observed
  assert.equal(outcome.state,'blocked')
  assert.equal(outcome.usage,null)
  assert.equal(outcome.dispatchAllowed,false)
})

test('expired or ambiguously expiring OAuth, or an active profile, invalidates a Max label', () => {
  for (const row of ['Login: Expired — log in again','Login: may have ended','Login: any day now','Profile: active']) {
    assert.equal(readStatusAuth({complete:true,lines:['Login method: Claude Max',row]}),null)
  }
})

test('another session, another input, unsupported command output and a permission request stay closed', async t => {
  for (const [frames,state] of [
    [[init,{...report,session_id:'other'}],'unknown'],
    [[init,{...report,user_message_uuid:'other'},result],'unknown'],
    [[init,{...report,usage_report:undefined},result],'unknown'],
    [[{type:'control_request',request_id:'permission-fixture'}],'blocked'],
    [[init,report,{...result,terminal_reason:'hook_stopped'}],'blocked'],
  ]) {
    const {peer,observed} = fixture(t)
    peer.end(jsonl(frames))
    const outcome=await observed
    assert.equal(outcome.state,state)
    assert.equal(outcome.dispatchAllowed,false)
  }
})

test('split, malformed or oversized packets and early EOF cannot become a completed observation', async t => {
  for (const [bytes, reason] of [[Buffer.from('{"type":'), 'truncated_frame'],
    [Buffer.from('broken\n'),'malformed_native_frame'],[Buffer.from([0xff,10]),'malformed_native_frame'],
    [Buffer.alloc(1024*1024+1,32),'frame_too_large'],[jsonl([init,report]),'stream_ended_before_result']]) {
    const {peer,observed} = fixture(t)
    peer.end(bytes)
    assert.equal((await observed).reason,reason)
  }
})

test('missing credits and credits on stay distinct from a hard subscription-only route', async t => {
  for (const [extra, expected] of [[undefined,'unknown'],[{is_enabled:true},'blocked']]) {
    const {peer,observed} = fixture(t)
    peer.end(jsonl([init,{...report,usage_report:{...report.usage_report,rate_limits:{limits:[],extra_usage:extra}}},result]))
    const observedUsage=await observed
    assert.equal(observedUsage.state,expected)
    assert.equal(observedUsage.dispatchAllowed,false)
  }
})

test('timeouts and caller cancellation remove observers without sending data or closing the peer', async t => {
  const first=fixture(t,{timeoutMs:10})
  assert.equal((await first.observed).reason,'observation_timed_out')
  assert.equal(first.app.listenerCount('data'),0)
  assert.equal(first.app.destroyed,false)
  const controller = new AbortController()
  const second=fixture(t,{signal:controller.signal})
  controller.abort()
  assert.equal((await second.observed).reason,'observation_aborted')
  assert.equal(second.app.destroyed,false)
})

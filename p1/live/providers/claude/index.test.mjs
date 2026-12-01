import test from 'node:test'
import assert from 'node:assert/strict'
import { inspect } from './index.mjs'
import { readFastPanel, readStatusAuth, readUsagePanel, readSystemInit, readUsageReport, createResultReader } from './signals.mjs'

const model = 'claude-sonnet-5-5'
const scope = { sessionId: 'native-session-fixture', inputUuid: 'one-synthetic-input', model }
const inspected = selection => inspect({ selection })
const panel = (...lines) => ({ complete: true, lines })

test('inspection never starts a process and injected readiness cannot stand in for a selection', async () => {
  for (const value of [null, {}, { model, effort: ' ' }, { model:'sonnet',effort:'high' }]) {
    assert.equal((await inspected(value)).code,'claude_selection_required')
  }
  const response = await inspect({ selection: { model:'sonnet',effort:'high' }, live: true, creditsEnabled: false, state:'ready' })
  assert.equal(response.state,'blocked')
})

test('active authentication method is required; inactive keys never become a second route', () => {
  assert.equal(readStatusAuth(panel('Login method: Claude Max','API key: not in use')), 'personal_subscription')
  assert.equal(readStatusAuth(panel('Authentication method: claude.ai','Subscription type: Max','API provider: firstParty')), 'personal_subscription')
  for (const p of [
    panel('Account: Max', 'Provider: firstParty'), panel('Login method: Claude Max (not in use)','Login method: Claude Console'),
    panel('Login method: Claude Max','API key source: /login managed key'),
    panel('Login method: Claude Max','API provider: Bedrock'),
    { complete:false, lines:['Login method: Claude Max'] },
  ]) assert.equal(readStatusAuth(p),null)
})

test('fast mode accepts an explicit current value and preserves cooldown and uncertainty', () => {
  assert.equal(readFastPanel(panel('Fast mode: off')),'off')
  assert.equal(readFastPanel(panel('Fast mode is ON.')),'on')
  assert.equal(readFastPanel(panel('Fast mode: cooldown')),'cooldown')
  for (const p of [panel('Sonnet does not support fast mode'),panel('Set fast mode: off'),
    panel('Fast mode: off','Fast mode: on'),{complete:false,lines:['Fast mode: off']}]) {
    assert.equal(readFastPanel(p),null)
  }
})

test('account windows and credits row stay independent of usage estimates and preauthorization', () => {
  assert.deepEqual(readUsagePanel(panel('Session','Estimated cost: $0.00')), {view:'unknown',planWindowSeen:false,creditsRow:'unknown'})
  const lines = ['Current session','11% used','Current week (all models)','30% used']
  assert.equal(readUsagePanel(panel(...lines)).creditsRow,'not_seen')
  for (const value of ['0% used','Unlimited']) assert.equal(readUsagePanel(panel(...lines,'Usage credits',value)).creditsRow,'enabled')
  assert.equal(readUsagePanel(panel(...lines,'Usage credits: unavailable')).creditsRow,'unclassified')
  assert.equal(readUsagePanel(panel('Showing last-known usage',...lines,'Usage credits: Unlimited')).creditsRow,'unknown')
  assert.equal(readUsagePanel(panel('Failed to fetch usage',...lines)).view,'unavailable')
  assert.equal(readUsagePanel({ complete:false, lines }).view,'unknown')
})

test('native init distinguishes explicitly empty tool arrays from absent arrays and allows only known fields', () => {
  const init = {type:'system',subtype:'init',session_id:scope.sessionId,claude_code_version:'2.1.317',
    fast_mode_state:'off',tools:[],mcp_servers:[],apiKeySource:'none', unneeded:'redacted-fixture'}
  assert.deepEqual(readSystemInit(init,scope.sessionId),{fastMode:'off',toolsEmpty:true,mcpEmpty:true,apiKeySource:'none'})
  assert.equal(readSystemInit({...init,tools:undefined},scope.sessionId).toolsEmpty,null)
  assert.equal(readSystemInit(init,'other'),null)
})

const nativeUsage = {type:'assistant',session_id:scope.sessionId,user_message_uuid:scope.inputUuid,parent_tool_use_id:null,
  usage_report:{session:{total_cost_usd:0},rate_limits:{limits:[],extra_usage:{is_enabled:false}}}}
test('only a bound SDK /usage report with an explicit boolean can confirm credits state', () => {
  assert.deepEqual(readUsageReport(nativeUsage,scope),{eligibleAccountReport:true,creditsEnabled:false,meterCount:0})
  const withoutLimits={...nativeUsage,usage_report:{session:{total_cost_usd:0},rate_limits:null}}
  assert.equal(readUsageReport(withoutLimits,scope).eligibleAccountReport,true)
  assert.equal(readUsageReport(withoutLimits,scope).creditsEnabled,null)
  for (const other of [{session_id:'other'},{user_message_uuid:'other'},{parent_tool_use_id:'child'},
    {user_message_uuids:[scope.inputUuid,'other']}, {usage_report:undefined}, {usage_report:{}}]) {
    assert.deepEqual(readUsageReport({...nativeUsage,...other},scope),{eligibleAccountReport:false,creditsEnabled:null,meterCount:null})
  }
})

const echo = {session_id:scope.sessionId,user_message_uuid:scope.inputUuid}
const assistant = {...echo,type:'assistant',uuid:'frame-a',parent_tool_use_id:null,
  message:{id:'msg-one',model,content:[{type:'text',text:'OK'}]}}
const result = {...echo,type:'result',uuid:'frame-r',subtype:'success',is_error:false,num_turns:1,result:'OK'}
function collect(frames) {
  const reader = createResultReader(scope)
  for (const frame of frames) reader.push(frame)
  return reader.finish()
}

test('bound reply and native result deliver once; duplicates and children do not reassign the answer', () => {
  const child = {...assistant,agent_id:'another-agent',user_message_uuid:undefined,message:{...assistant.message,model:'other'}}
  assert.deepEqual(collect([child, assistant, assistant, result, result]),{state:'completed',model,text:'OK',reason:'matched_native_result'})
})

test('multiple content frames may share a message ID with the input echo only on the first frame', () => {
  const thinking={...assistant,uuid:'thought',message:{...assistant.message,content:[{type:'thinking',thinking:'ignored'}]}}
  assert.equal(collect([thinking,{...assistant,user_message_uuid:undefined},result]).text,'OK')
})

test('a disconnect, altered replay, mixed input, local result or bad turn cannot complete', () => {
  for (const frames of [[assistant], [result], [assistant,{...result,user_message_uuid:'other'}],
    [assistant,{...result,user_message_uuids:[scope.inputUuid,'other']}],[assistant,{...result,num_turns:0}],
    [assistant,result,{...assistant,message:{...assistant.message,content:[{type:'text',text:'different'}]}}],
    [assistant,result,{...assistant,uuid:'late'}]]) {
    assert.equal(collect(frames).state,'unknown')
    assert.equal(collect(frames).text,null)
  }
})

test('explicit model replacement, refusal, retry, quota, tools and interrupted results block delivery', () => {
  for (const frames of [[{...assistant,message:{...assistant.message,model:'claude-other'}}],
    [{...assistant,error:'rate_limit'}],[{...assistant,message:{...assistant.message,content:[{type:'tool_use'}]}}],
    [assistant,{...result,terminal_reason:'hook_stopped'}], [assistant,{...result,fast_mode_state:'on'}],
    [{...echo,type:'system',subtype:'model_refusal_fallback'},assistant,result],
    [{...echo,type:'system',subtype:'api_retry'},assistant,result]]) {
    assert.equal(collect(frames).state,'blocked')
    assert.equal(collect(frames).text,null)
  }
})

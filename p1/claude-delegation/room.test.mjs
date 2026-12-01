import assert from 'node:assert/strict'
import test from 'node:test'
import {availableScenarios, choices, delegatedChoice, nativeProfiles} from './contract.ts'
import {createRoomPort, preflight} from './room.ts'

function storage() {
  const saved = new Map()
  return {
    saved, writes: 0, failAt: 0,
    getItem: key => saved.get(key) ?? null,
    setItem(key, value) {
      if (++this.writes === this.failAt) throw new Error('injected storage failure')
      saved.set(key,value)
    },
  }
}
const send = (room,cmd) => room.dispatch({expectSeq:room.export().seq,...cmd})
const parent = (r,id) => send(r,{type:'select_parent',choiceId:id})
const choose = id => choices.find(c => c.id === id)
const task = (room,id) => room.export().tasks.find(t => t.id === id)
const run = (r,id) => send(r,{type:'send',taskId:id})
const setScene = (r,id,scenario) => send(r,{type:'scenario',taskId:id,scenario})
function plan(r,scope,source,text='  合成测试消息\n保留原文  ',choiceId) {
  assert.ok(send(r,{type:'plan',scope,source,text,choiceId}))
  return r.export().tasks.at(-1).id
}
function setup() {
  const saved = storage()
  const r = createRoomPort(saved)
  assert.ok(parent(r,'opus-high'))
  return {r,saved}
}

test('initial selection is empty; only a deliberate parent selection persists and enables planning', () => {
  const s = storage(), r = createRoomPort(s)
  assert.equal(r.export().parent,null)
  assert.equal(send(r,{type:'plan',scope:'child',text:'示例',source:'parent'}),false)
  for (const extra of [{source:'parent'},{actor:'claude'}]) {
    assert.equal(send(r,{type:'select_parent',choiceId:'opus-high',...extra}),false)
  }
  assert.equal(parent(r,'missing'),false)
  assert.equal(parent(r,'opus-high'),true)
  assert.equal(parent(r,'opus-high'),false)
  assert.deepEqual(createRoomPort(s).export(),r.export())
  assert.equal(s.writes,1)
})

test('parent messages use the latest parent pair; child plans and already sent parent snapshots remain independent', () => {
  const {r,saved} = setup()
  const done = plan(r,'parent','yan')
  assert.ok(run(r,done))
  const waiting = plan(r,'parent','yan','同一母会话中的下一条消息')
  const inherited = plan(r,'child','inherit','继承规划时母选择')
  const assigned = plan(r,'child','parent','整理草稿')
  assert.ok(parent(r,'opus-medium'))
  assert.equal(task(r,waiting).choice.id,'opus-medium')
  assert.equal(task(r,inherited).choice.id,'opus-high')
  assert.equal(task(r,assigned).choice.id,'sonnet-medium')
  assert.equal(task(r,done).prepared.choice.id,'opus-high')
  for (const id of [waiting,inherited,assigned]) assert.ok(run(r,id))
  assert.equal(r.export().simulatedSends,4)
  assert.equal(r.export().realRequests,0)
  assert.deepEqual(createRoomPort(saved).export(),r.export())
})

test('visible mother delegation is deterministic; a child choice manually supplied by Yan cannot masquerade as a mother proposal', () => {
  const {r} = setup()
  assert.equal(delegatedChoice('整理草案').id,'sonnet-medium')
  assert.equal(delegatedChoice('独立复核草案').id,'opus-high')
  for (const source of ['parent','inherit']) {
    assert.equal(send(r,{type:'plan',scope:'child',source,choiceId:'opus-medium',text:'混淆来源'}),false)
  }
  const raw = '  独立审阅\n  '
  const id = plan(r,'child','parent',raw)
  assert.equal(task(r,id).text,raw)
  assert.equal(task(r,id).source,'parent')
  assert.deepEqual(task(r,id).choice,delegatedChoice(raw))
  const planned = r.export().events.find(e => e.taskId === id)
  assert.equal(planned.kind,'plan')
  assert.equal(planned.text,raw)
  assert.equal(planned.source,'parent')
  assert.equal(r.export().simulatedSends,0)
})

test('only Yan can revise her child pin; neither mother, inheritance nor receipt can override it', () => {
  const {r} = setup()
  const id = plan(r,'child','parent','整理文案')
  const edit = (source,choiceId) => send(r,{type:'select_child',taskId:id,source,choiceId})
  assert.ok(edit('yan','sonnet-high'))
  for (const source of ['parent','inherit']) assert.equal(edit(source),false)
  assert.equal(task(r,id).source,'yan')
  assert.equal(task(r,id).choice.id,'sonnet-high')
  assert.ok(edit('yan','opus-medium'))
  assert.ok(run(r,id))
  assert.equal(edit('yan','sonnet-high'),false)
  assert.equal(r.export().parent.id,'opus-high')
  assert.equal(task(r,id).observedEffort,'medium')
})

const blocked = ['unknown_model','unknown_effort','foreign_scope','unavailable','reroute','downgrade','quota','payment_unknown','paid_credits','unknown_route','api_route','foreign_route']
for (const scenario of blocked) {
  test(scenario + ' blocks before durable dispatch and never changes the assigned choice', () => {
    const {r,saved} = setup()
    const id = plan(r,'child','yan','额度或路由测试','sonnet-high')
    assert.ok(setScene(r,id,scenario))
    const before = preflight(task(r,id))
    assert.equal(before.allowed,false)
    assert.ok(run(r,id))
    const t = task(r,id)
    assert.deepEqual(t.prepared,before)
    assert.equal(t.status,'blocked')
    assert.equal(t.opId,null)
    assert.equal(t.receipt,null)
    assert.equal(t.choice.id,'sonnet-high')
    assert.equal(r.export().parent.id,'opus-high')
    assert.equal(r.export().simulatedSends,0)
    assert.equal(run(r,id),false)
    assert.deepEqual(createRoomPort(saved).export(),r.export())
    if (scenario === 'foreign_scope') assert.deepEqual([before.effectiveModel,before.effectiveEffort],[null,null])
    if (scenario === 'payment_unknown') assert.deepEqual([before.included,before.paidCredits],[null,null])
    if (scenario === 'paid_credits') assert.equal(before.paidCredits,true)
    if (scenario === 'reroute') assert.notEqual(before.effectiveModel,t.choice.modelId)
    if (scenario === 'downgrade') assert.equal(before.effectiveEffort,'medium')
  })
}

test('clearing a failed preflight requires an explicit edit and a new send gesture', () => {
  const {r} = setup()
  const id = plan(r,'child','inherit')
  assert.ok(setScene(r,id,'unavailable') && run(r,id))
  assert.ok(setScene(r,id,'ready'))
  assert.equal(task(r,id).status,'planned')
  assert.equal(r.export().simulatedSends,0)
  assert.ok(run(r,id))
  assert.equal(task(r,id).status,'completed')
})

const postCases = ['disconnect','post_reroute','post_downgrade','post_unknown']
for (const scenario of postCases) {
  test(scenario + ' retains exactly one operation and cannot be replayed, including after reload', () => {
    const {r,saved} = setup()
    const id = plan(r,'child','yan','原始任务文本','sonnet-high')
    setScene(r,id,scenario)
    assert.ok(run(r,id))
    const t = task(r,id)
    assert.equal(t.status,'interrupted_needs_review')
    assert.equal(t.prepared.allowed,true)
    assert.equal(t.prepared.effectiveEffort,'high')
    assert.equal(r.export().events.filter(e => e.kind === 'dispatch').length,1)
    assert.equal(r.export().events.filter(e => e.kind === 'receipt').length,0)
    assert.equal(r.export().simulatedSends,1)
    if (scenario === 'disconnect') assert.equal(t.receipt,null)
    if (scenario === 'post_unknown') assert.equal(t.observedEffort,null)
    if (scenario === 'post_reroute') assert.notEqual(t.observedModel,t.choice.modelId)
    if (scenario === 'post_downgrade') assert.equal(t.observedEffort,'medium')
    const writes = saved.writes
    const reopened = createRoomPort(saved)
    assert.deepEqual(reopened.export(),r.export())
    assert.equal(run(reopened,id),false)
    assert.equal(reopened.dispatch({type:'ack',taskId:id,opId:t.opId}),false)
    assert.equal(setScene(reopened,id,'ready'),false)
    assert.equal(saved.writes,writes)
    assert.ok(send(reopened,{type:'abort',taskId:id}))
    assert.equal(task(reopened,id).opId,t.opId)
    assert.equal(reopened.export().simulatedSends,1)
  })
}

test('old click and repeated success receipt are idempotent and cannot settle another task', () => {
  const {r,saved} = setup()
  const first = plan(r,'parent','yan')
  const second = plan(r,'child','parent','整理资料')
  const stale = {type:'send',taskId:first,expectSeq:r.export().seq}
  assert.ok(r.dispatch(stale))
  assert.equal(r.dispatch(stale),false)
  const t = task(r,first)
  const durable = saved.writes
  for (let i=0; i<3; i++) assert.ok(r.dispatch({type:'ack',taskId:first,opId:t.opId}))
  assert.equal(r.dispatch({type:'ack',taskId:second,opId:t.opId}),false)
  assert.equal(saved.writes,durable)
  assert.equal(r.export().events.filter(e => e.kind === 'receipt').length,1)
})

test('storage error before intent prevents send; error saving receipt leaves a recoverable, unrepeatable intent', () => {
  for (const offset of [1,2]) {
    const {r,saved} = setup()
    const id = plan(r,'child','inherit')
    saved.failAt = saved.writes + offset
    let updates = 0
    r.subscribe(() => updates++)
    assert.throws(() => run(r,id),/injected storage failure/)
    const recovered = createRoomPort(saved)
    assert.deepEqual(recovered.export(),r.export())
    if (offset === 1) {
      assert.equal(updates,0)
      assert.equal(task(recovered,id).status,'planned')
      assert.equal(recovered.export().simulatedSends,0)
    } else {
      assert.equal(updates,1)
      assert.equal(task(recovered,id).status,'interrupted_needs_review')
      assert.equal(recovered.export().simulatedSends,1)
      assert.equal(run(recovered,id),false)
    }
  }
})

test('stale writer cannot overwrite another page; unrelated project keys remain intact', () => {
  const {r,saved} = setup()
  saved.setItem('p0-unrelated','keep')
  const stale = createRoomPort(saved)
  plan(r,'parent','yan')
  assert.throws(() => parent(stale,'opus-medium'),/另一个页面/)
  assert.equal(createRoomPort(saved).export().parent.id,'opus-high')
  assert.equal(saved.getItem('p0-unrelated'),'keep')
  assert.equal(saved.saved.size,2)
})

test('invalid saved receipt bindings stop recovery and preserve original bytes', () => {
  const {r,saved} = setup()
  const id = plan(r,'parent','yan')
  run(r,id)
  const key = [...saved.saved.keys()][0]
  const corrupt = JSON.parse(saved.getItem(key))
  corrupt.events.at(-1).observedModel = 'wrong'
  saved.setItem(key,JSON.stringify(corrupt))
  const writes = saved.writes
  assert.throws(() => createRoomPort(saved),/账本/)
  assert.equal(saved.writes,writes)
  assert.equal(saved.getItem(key),JSON.stringify(corrupt))
})

test('retired or altered tuple is rejected even when the choice ID still exists', () => {
  const base = {id:'retired-task',choice:{...choose('opus-high'),modelId:'other-release'},scenario:'ready'}
  assert.equal(preflight(base).allowed,false)
  assert.deepEqual(availableScenarios({nativePlan:null}).sort(),[...blocked,...postCases,'ready','ready_session_only'].sort())
})

test('confirmed success can use the same operation’s preflight without inventing fields on its receipt', () => {
  const {r,saved} = setup()
  const id = plan(r,'child','inherit')
  assert.ok(setScene(r,id,'ready_session_only') && run(r,id))
  const t = task(r,id)
  assert.equal(t.status,'completed')
  assert.equal(t.basis,'session_preflight')
  assert.deepEqual([t.observedModel,t.observedEffort],[null,null])
  assert.equal(t.prepared.effectiveEffort,'high')
  assert.deepEqual(createRoomPort(saved).export(),r.export())
  const key = [...saved.saved.keys()][0]
  const corrupt = JSON.parse(saved.getItem(key))
  corrupt.events.at(-1).basis = 'request_observation'
  saved.setItem(key,JSON.stringify(corrupt))
  assert.throws(() => createRoomPort(saved),/账本/)
})

test('stopped, blocked and unresolved parents prevent attached work without freezing other session tasks', () => {
  for (const outcome of ['abort','quota','disconnect']) {
    const {r,saved} = setup()
    const p = plan(r,'parent','yan','拟执行的母任务')
    const attach = () => send(r,{type:'plan',scope:'child',source:'inherit',text:'关联子项',parentTaskId:p})
    assert.ok(attach())
    const kid = r.export().tasks.at(-1).id
    const independent = plan(r,'child','inherit','独立任务')
    if (outcome === 'abort') assert.ok(send(r,{type:'abort',taskId:p}))
    else { assert.ok(setScene(r,p,outcome)); assert.ok(run(r,p)) }
    const before = r.export().seq
    assert.equal(attach(),false)
    assert.equal(run(r,kid),false)
    assert.equal(r.export().seq,before)
    assert.equal(r.export().previews[kid].allowed,false)
    assert.equal(task(r,kid).opId,null)
    assert.equal(run(createRoomPort(saved),kid),false)
    assert.ok(run(r,independent))
    if (outcome === 'quota') {
      assert.ok(setScene(r,p,'ready'))
      assert.ok(run(r,p))
      assert.equal(r.export().previews[kid].allowed,true)
      assert.equal(task(r,kid).status,'planned')
      assert.ok(attach())
      assert.ok(run(r,kid))
    }
  }
})

test('inconsistent restored history rejects bypassing a blocked state or nesting a parent under a parent', () => {
  const {r,saved} = setup()
  const p = plan(r,'parent','yan')
  setScene(r,p,'quota')
  run(r,p)
  setScene(r,p,'ready')
  run(r,p)
  plan(r,'parent','yan','独立的母任务')
  const key = [...saved.saved.keys()][0]
  const ledger = JSON.parse(saved.getItem(key))
  const skipped = structuredClone(ledger)
  skipped.events = skipped.events.filter(e => !(e.kind === 'scenario' && e.scenario === 'ready'))
  skipped.events.forEach((e,i) => { e.seq = i+1 })
  saved.setItem(key,JSON.stringify(skipped))
  assert.throws(() => createRoomPort(saved),/账本/)
  ledger.events.at(-1).parentTaskId = p
  saved.setItem(key,JSON.stringify(ledger))
  assert.throws(() => createRoomPort(saved),/账本/)
})

test('RoomPort export carries fresh checks only for unsent work and preserves the dispatch-time evidence afterwards', () => {
  const {r,saved} = setup()
  const planned = plan(r,'parent','yan')
  assert.equal(r.export().previews[planned].effectiveEffort,'high')
  assert.ok(run(r,planned))
  const historical = structuredClone(r.export().previews[planned])
  assert.ok(parent(r,'opus-medium'))
  const aborted = plan(r,'child','inherit')
  assert.ok(send(r,{type:'abort',taskId:aborted}))
  assert.equal(r.export().previews[aborted],null)
  assert.deepEqual(createRoomPort(saved).export().previews[planned],historical)
})

test('older exact observed receipts retain their provenance but a missing pair cannot acquire an invented basis', () => {
  const {r,saved} = setup()
  const id = plan(r,'parent','yan')
  run(r,id)
  const key = [...saved.saved.keys()][0]
  const log = JSON.parse(saved.getItem(key))
  const last = log.events.at(-1)
  delete last.basis
  saved.setItem(key,JSON.stringify(log))
  const recovered = task(createRoomPort(saved),id)
  assert.equal(recovered.basis,'request_observation')
  last.observedEffort = null
  saved.setItem(key,JSON.stringify(log))
  assert.throws(() => createRoomPort(saved),/账本/)
})

function native(r,profile,parentTaskId) {
  const c = {type:'plan',scope:'child',nativeProfile:profile,source:nativeProfiles[profile].source,
    text:'  合成子项 ' + profile + '\n', parentTaskId}
  assert.ok(send(r,c))
  return r.export().tasks.at(-1).id
}
test('all provider samples persist their own target, selecting source, unmodified native selector, and child bindings', () => {
  const {r,saved} = setup()
  for (const [profile,entry] of Object.entries(nativeProfiles)) {
    const id = native(r,profile), t = task(r,id), p = t.nativePlan
    assert.equal(t.source,entry.source)
    assert.equal(p.assignedBy,entry.source === 'parent' ? 'parent' : 'yan')
    assert.equal(p.profile,profile)
    assert.equal(p.binding.taskId,id)
    assert.equal(p.binding.operationId,id+'/send')
    assert.deepEqual(t.choice,p.target)
    assert.equal(t.nativeReceipt,null)
    assert.equal(t.opId,null)
    const before = r.export().previews[id]
    assert.deepEqual(before.handshake.binding,p.binding)
    assert.equal(before.handshake.rawModel,p.rawModel)
    assert.equal(before.handshake.rawEffort,p.rawEffort)
    assert.equal(send(r,{type:'select_child',taskId:id,choiceId:'sonnet-high',source:'yan'}),false)
    if (p.provider !== 'claude') assert.match(p.target.modelId,/^fixture-/)
    assert.equal(r.export().parent.id,'opus-high')
  }
  assert.deepEqual(createRoomPort(saved).export(),r.export())
  assert.equal(r.export().simulatedSends,0)
})

test('family alias, full definition and inheritance are distinct from an independently observed child pair', () => {
  const {r} = setup()
  const alias = native(r,'claude_alias'), full = native(r,'claude_definition'), inherited = native(r,'claude_inherit')
  assert.equal(task(r,alias).nativePlan.rawModel,'sonnet')
  assert.equal(task(r,alias).nativePlan.rawEffort,null)
  assert.equal(task(r,full).nativePlan.rawModel,task(r,full).choice.modelId)
  assert.equal(task(r,full).nativePlan.rawEffort,'high')
  assert.equal(task(r,inherited).nativePlan.rawModel,'inherit')
  parent(r,'opus-medium')
  assert.equal(task(r,inherited).choice.effort,'high')
  assert.ok(setScene(r,alias,'alias_only') && run(r,alias))
  assert.equal(task(r,alias).status,'blocked')
  assert.equal(task(r,alias).prepared.effectiveModel,null)
  assert.equal(task(r,alias).nativeReceipt,null)
  assert.ok(setScene(r,alias,'ready') && run(r,alias))
  const t = task(r,alias)
  assert.equal(t.prepared.effectiveModel,t.choice.modelId)
  assert.equal(t.observedModel,t.choice.modelId)
  assert.ok(t.nativeReceipt.every(p => p.status === 'completed'))
})

test('allowlist replacement and unavailable child each stop only that child; parent and sibling still complete', () => {
  for (const scene of ['allowed_replacement','unavailable']) {
    const {r} = setup()
    const p = plan(r,'parent','yan','同一母任务'), a = native(r,'claude_definition',p), b = native(r,'claude_alias',p)
    assert.ok(setScene(r,a,scene) && run(r,a))
    const t = task(r,a)
    assert.equal(t.opId,null)
    assert.equal(t.status,'blocked')
    assert.equal(t.observedModel,null)
    if (scene === 'allowed_replacement') assert.notEqual(t.prepared.handshake.reportedModel,t.choice.modelId)
    assert.ok(run(r,b) && run(r,p))
    for (const id of [b,p]) assert.equal(task(r,id).status,'completed')
    assert.equal(r.export().simulatedSends,2)
    assert.equal(r.export().parent.id,'opus-high')
  }
})

test('AG pro/inherit are coarse selectors; a separate exact session can run, and scoped followups never settle or replay a task', () => {
  const {r,saved} = setup()
  const ids = ['agy_tier','agy_inherit','agy_session'].map(profile => native(r,profile))
  const sessions = ids.map(id => task(r,id).nativePlan.binding.sessionId)
  assert.equal(new Set(sessions).size,3)
  for (let i=0; i<2; i++) {
    const id = ids[i]
    run(r,id)
    const t = task(r,id)
    assert.equal(t.nativePlan.rawModel,i === 0 ? 'pro' : 'inherit')
    assert.equal(t.prepared.handshake.rawEffort,null)
    assert.equal(t.prepared.effectiveModel,null)
    assert.equal(t.opId,null)
  }
  assert.ok(setScene(r,ids[2],'disconnect') && run(r,ids[2]))
  const note = (idx,sid) => send(r,{type:'native_note',taskId:ids[idx],sessionId:sid,text:'  合成跟进\n只查进度  '})
  assert.equal(note(0,sessions[2]),false)
  assert.equal(note(2,sessions[0]),false)
  assert.ok(note(2,sessions[2]))
  assert.equal(task(r,ids[2]).status,'interrupted_needs_review')
  assert.equal(task(r,ids[2]).nativeReceipt,null)
  const opened = createRoomPort(saved)
  assert.deepEqual(opened.export(),r.export())
  assert.equal(opened.export().simulatedSends,1)
  assert.deepEqual(ids.map(id => task(opened,id).nativeNotes.length),[0,0,1])
  assert.equal(run(opened,ids[2]),false)
})

test('Codex session, fork, subagent inheritance, role override, and turn override keep separate operation scopes', () => {
  const {r} = setup()
  const profiles = ['codex_session','codex_fork','codex_agent_inherit','codex_subagent','codex_model_only','codex_turn']
  const plans = Object.fromEntries(profiles.map(profile => [profile,task(r,native(r,profile)).nativePlan]))
  const fork = plans.codex_fork,turn = plans.codex_turn
  assert.equal(fork.binding.sessionId,turn.binding.sessionId)
  assert.notEqual(fork.binding.threadId,turn.binding.threadId)
  assert.notEqual(fork.forkedFromThreadId,turn.binding.threadId)
  assert.equal(plans.codex_agent_inherit.forkedFromThreadId,null)
  assert.equal(plans.codex_agent_inherit.rawModel,null)
  assert.equal(plans.codex_agent_inherit.rawEffort,null)
  assert.equal(plans.codex_model_only.rawEffort,null)
  assert.equal(plans.codex_subagent.rawEffort,'medium')
  assert.deepEqual(plans.codex_agent_inherit.parentSelection,{modelId:'fixture-codex-model-A',effort:'high'})
  assert.deepEqual(plans.codex_subagent.parentSelection,plans.codex_agent_inherit.parentSelection)
  assert.notEqual(plans.codex_agent_inherit.target.modelId,plans.codex_subagent.target.modelId)
  assert.notEqual(plans.codex_agent_inherit.target.effort,plans.codex_subagent.target.effort)
  assert.ok(setScene(r,plans.codex_model_only.binding.taskId,'unknown_effort') && run(r,plans.codex_model_only.binding.taskId))
  assert.equal(task(r,plans.codex_model_only.binding.taskId).opId,null)
  for (const p of [fork,turn,plans.codex_subagent,plans.codex_session,plans.codex_agent_inherit]) {
    assert.ok(run(r,p.binding.taskId))
    assert.equal(task(r,p.binding.taskId).status,'completed')
  }
})

for (const scene of ['summary_only','foreign_child_receipt','branch_only','post_unknown','post_reroute','post_downgrade','summary_with_child']) {
  test('native child outcome ' + scene + ' is decided only by matching child evidence and survives restart', () => {
    const {r,saved} = setup()
    const id = native(r,'codex_fork')
    assert.ok(setScene(r,id,scene) && run(r,id))
    const t = task(r,id)
    assert.equal(t.status,scene === 'summary_with_child' ? 'completed' : 'interrupted_needs_review')
    assert.equal(t.prepared.allowed,true)
    assert.ok(t.nativeReceipt.length)
    if (scene === 'summary_only' || scene === 'branch_only' || scene === 'foreign_child_receipt') {
      assert.deepEqual([t.observedModel,t.observedEffort],[null,null])
      assert.equal(t.basis,null)
    }
    if (scene === 'summary_with_child') {
      assert.equal(t.nativeReceipt[0].models.length,2)
      assert.equal(t.observedModel,t.choice.modelId)
    }
    assert.equal(r.export().parent.id,'opus-high')
    const reopened = createRoomPort(saved)
    assert.deepEqual(reopened.export(),r.export())
    assert.equal(run(reopened,id),false)
    assert.equal(reopened.export().simulatedSends,1)
  })
}

test('native recovery rejects altered child ownership, malformed usage summaries, redirected progress and selector-only proof', () => {
  const {r,saved} = setup()
  const id = native(r,'agy_session')
  const t = task(r,id)
  setScene(r,id,'summary_with_child')
  run(r,id)
  send(r,{type:'native_note',taskId:id,sessionId:t.nativePlan.binding.sessionId,text:'核对进度'})
  const key = [...saved.saved.keys()][0]
  const original = JSON.parse(saved.getItem(key))
  for (const change of [
    logs => { logs.find(e => e.kind === 'plan').nativePlan.binding.taskId = 'sibling' },
    logs => { logs.find(e => e.kind === 'receipt').nativeReceipt[1].binding.turnId = 'other' },
    logs => { logs.find(e => e.kind === 'receipt').nativeReceipt[0].models = 'invalid' },
    logs => { logs.find(e => e.kind === 'dispatch').evidence.handshake.binding.threadId = 'wrong' },
    logs => { logs.find(e => e.kind === 'native_note').sessionId = 'another-session' },
    logs => { logs.find(e => e.kind === 'dispatch').evidence.handshake.reportedModel = 'pro' },
  ]) {
    const copy = structuredClone(original)
    change(copy.events)
    saved.setItem(key,JSON.stringify(copy))
    assert.throws(() => createRoomPort(saved),/账本/)
    assert.equal(saved.getItem(key),JSON.stringify(copy))
  }
})

test('a stored coarse or explicitly missing child report cannot silently gain exact handshake values', () => {
  for (const [profile,scene] of [['agy_tier','ready'],['agy_inherit','ready'],['claude_alias','alias_only'],
    ['codex_model_only','unknown_effort'],['codex_turn','unknown_model']]) {
    const {r,saved} = setup()
    const id = native(r,profile)
    if (scene !== 'ready') assert.ok(setScene(r,id,scene))
    run(r,id)
    const key = [...saved.saved.keys()][0]
    const original = JSON.parse(saved.getItem(key))
    const proof = original.events.at(-1).evidence
    proof.handshake.reportedModel = proof.effectiveModel = task(r,id).choice.modelId
    proof.handshake.reportedEffort = proof.effectiveEffort = task(r,id).choice.effort
    const bytes = JSON.stringify(original)
    saved.setItem(key,bytes)
    assert.throws(() => createRoomPort(saved),/账本/)
    assert.equal(saved.getItem(key),bytes)
  }
})

test('new dispatches require a personal route for the same provider and operation even on restore', () => {
  const {r,saved} = setup()
  const id = plan(r,'child','inherit')
  assert.ok(run(r,id))
  const key = [...saved.saved.keys()][0]
  const good = saved.getItem(key)
  for (const change of [
    e => { delete e.route }, e => { e.route.provider = 'codex' },
    e => { e.route.channel = 'api_organization' }, e => { e.route.operationId += '/other' },
  ]) {
    const log = JSON.parse(good)
    change(log.events.find(e => e.kind === 'dispatch').evidence)
    const bytes = JSON.stringify(log)
    saved.setItem(key,bytes)
    assert.throws(() => createRoomPort(saved),/账本/)
    assert.equal(saved.getItem(key),bytes)
  }
})

test('reading an older blocked task displays the recorded preflight, without inventing route evidence', () => {
  const {r,saved} = setup()
  const id = plan(r,'child','inherit')
  setScene(r,id,'unavailable')
  run(r,id)
  const key = [...saved.saved.keys()][0]
  const events = JSON.parse(saved.getItem(key)).events
  delete events.at(-1).evidence.route
  const old = JSON.stringify({version:1,events})
  saved.setItem(key,old)
  const reopened = createRoomPort(saved)
  assert.equal(reopened.export().previews[id].route,undefined)
  assert.equal(reopened.export().previews[id].available,false)
  assert.equal(saved.getItem(key),old)
})

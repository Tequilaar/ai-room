import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { openRoom } from './room.mjs'
import { createRelayFixture, fixtureSelections } from './wire-test/relay-fixture.mjs'

const seats = ['neon','claude','codex']
const selection = seat => ({model: 'test-' + seat, effort:'test-high'})
const inspect = async () => ({state:'ready',code:'fixture',reason:'local test',facts:{}})
function fake(calls, impl) {
  return Object.fromEntries(seats.map(seat => [seat,{ inspect, async execute(input) {
    calls.push({seat,...structuredClone({...input,signal:undefined,onText:undefined,onStopped:undefined,onProgress:undefined,onSuggestion:undefined,approve:undefined,onSteerReady:undefined})})
    const output = {taskId:input.taskId,opId:input.opId,...input.selection,text:'artifact '+seat,nativeSessionId:'test-session-'+seat}
    return impl ? impl(seat,input,output) : output
  } }]))
}
async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(),'airoom-engine-'))
  t.after(() => rm(directory,{force:true,recursive:true}))
  return directory
}
async function command(room, cmd) {
  return room.dispatch({...cmd,revision:(await room.snapshot()).revision})
}
async function choose(room) {
  for (const seat of seats) await command(room,{type:'select',seat,...selection(seat)})
}
async function start(room) {
  await choose(room)
  await command(room,{type:'start',text:'  preserve\noriginal  '})
}
test('three seats retain pinned choices, original, handoffs, native sessions and receipts after restart',async t=>{
  const directory=await temporary(t)
  const calls=[]
  const opts={directory,mode:'protocol-fixture',providers:fake(calls)}
  const room=await openRoom(opts)
  await start(room)
  await room.whenIdle()
  const done=await room.snapshot()
  assert.equal(done.task.state,'completed')
  assert.deepEqual(calls.map(c=>c.seat),seats)
  assert.deepEqual(calls.map(c=>c.handoffs.map(h=>h.seat)),[[],['neon'],['neon','claude']])
  assert(calls.every(c=>c.taskId===done.task.id && c.text==='  preserve\noriginal  '))
  assert(calls.every(c=>c.selection.model==='test-'+c.seat && c.selection.effort==='test-high'))
  assert.deepEqual(done.events.filter(e=>e.kind==='receipt').map(e=>e.seat),seats)
  assert.deepEqual(done.events.at(-1).native_session_map,Object.fromEntries(seats.map(s=>[s,'test-session-'+s])))
  assert.equal(new Set(done.events.map(e=>e.idempotency_key)).size,done.events.length)
  done.selections.neon.model='tampered'
  assert.equal((await room.snapshot()).selections.neon.model,'test-neon')
  await room.close()
  const restored=await openRoom(opts)
  assert.deepEqual((await restored.snapshot()).events,done.events)
  await restored.whenIdle()
  assert.equal(calls.length,3)
  await restored.close()
  await assert.rejects(openRoom({...opts,mode:'local'}),/模式不一致/)
})
test('competing revision, second writer and automatic resume are rejected; a new request closes a stopped task',async t=>{
  const directory=await temporary(t)
  const opts={directory,mode:'protocol-fixture',providers:fake([])}
  const room=await openRoom(opts)
  t.after(()=>room.close())
  await assert.rejects(openRoom(opts),/已有写入进程/)
  const outcomes=await Promise.allSettled(seats.slice(0,2).map(seat=>room.dispatch({type:'select',seat,...selection(seat),revision:0})))
  assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1)
  await command(room,{type:'start',text:'draft'})
  await room.whenIdle()
  const stopped=await room.snapshot()
  assert.equal(stopped.task.state,'blocked')
  await command(room,{type:'start',text:'second'}); await room.whenIdle()
  const replaced=await room.snapshot()
  assert.notEqual(replaced.task.id,stopped.task.id)
  assert.match(replaced.events.findLast(e=>e.kind==='abort').text,/^已由新的请求取代。$/)
  assert.equal(replaced.task.state,'blocked')
  const seat=replaced.task.seat
  await command(room,{type:'select',seat,...selection(seat)})
  assert.equal((await room.snapshot()).task.state,'blocked')
})
test('production never calls fixture execute and no browser payload confers authority',async t=>{
  const directory=await temporary(t)
  const calls=[]
  const room=await openRoom({directory,providers:fake(calls)})
  t.after(()=>room.close())
  await start(room)
  await room.whenIdle()
  assert.equal((await room.snapshot()).task.state,'blocked')
  await command(room,{type:'continue',authorize:true,bindings:{},provider:'neon',allowPayment:true})
  await room.whenIdle()
  assert.equal((await room.snapshot()).events.filter(e=>e.kind==='dispatch').length,0)
  assert.equal(calls.length,0)
})
test('a provider permit must bind its seat, operation, choice and native session',async t=>{
  const directory=await temporary(t)
  const providers=fake([])
  let executeCalls=0
  providers.neon.authorize=async ({taskId,opId,selection})=>({provider:'claude',taskId,opId,...selection,nativeSessionId:'S',execute:async()=>{executeCalls++}})
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await start(room); await room.whenIdle()
  assert.equal((await room.snapshot()).task.state,'blocked')
  assert.equal(executeCalls,0)
  providers.neon.authorize=async ({taskId,opId,selection})=>({provider:'neon',taskId,opId,...selection,nativeSessionId:'S',selectionEvidence:{model:'session',effort:'session'},async execute() {
    executeCalls++
    return {taskId,opId,...selection,nativeSessionId:'other-session',text:'x'}
  }})
  await command(room,{type:'continue'}); await room.whenIdle()
  assert.equal((await room.snapshot()).task.state,'interrupted_needs_review')
  assert.equal(executeCalls,1)
  await assert.rejects(command(room,{type:'continue'}),/不能继续/)
})
test('wrong or ambiguous final receipt stops that exact operation without replay or next-seat handoff',async t=>{
  const directory=await temporary(t)
  const calls=[]
  const opts={directory,mode:'protocol-fixture',providers:fake(calls,(seat,input,out)=>seat==='claude'?{...out,opId:'other'}:out)}
  const room=await openRoom(opts)
  await start(room); await room.whenIdle()
  let snapshot=await room.snapshot()
  assert.equal(snapshot.task.state,'interrupted_needs_review')
  assert.equal(snapshot.task.seat,'claude')
  assert.equal(snapshot.events.filter(e=>e.kind==='artifact').length,1)
  await room.close()
  const reopened=await openRoom(opts)
  await assert.rejects(command(reopened,{type:'continue'}),/不能继续/)
  snapshot=await command(reopened,{type:'abort'})
  assert.equal(snapshot.task.state,'aborted')
  assert.equal(calls.length,2)
  await reopened.close()
})
test('disconnect after durable intent disregards a late result even when a transport ignores cancellation',async t=>{
  const directory=await temporary(t)
  const calls=[]
  let started,finish
  const startedWork = new Promise(resolve=>{started=resolve})
  const opts={directory,mode:'protocol-fixture',providers:fake(calls,(_seat,_input,out)=>new Promise(resolve=>{
    started();finish=()=>resolve(out)
  }))}
  const room=await openRoom(opts)
  await start(room);await startedWork
  const stopped=await room.disconnect()
  const count=stopped.revision
  assert.equal(stopped.task.state,'interrupted_needs_review')
  finish()
  await room.whenIdle()
  assert.equal((await room.snapshot()).revision,count)
  assert.equal((await room.snapshot()).events.filter(e=>e.kind==='receipt').length,0)
  await room.close()
  const reopened=await openRoom(opts)
  assert.equal((await reopened.snapshot()).revision,count)
  assert.equal(calls.length,1)
  await reopened.close()
})
test('abrupt process death releases writer lock and restores an unknown submission without dispatching', {timeout:14000},async t=>{
  const directory=await temporary(t)
  const program=`
    import {openRoom} from ${JSON.stringify(new URL('./room.mjs',import.meta.url).href)}
    const stalled={inspect:()=>({state:'ready'}),execute:()=>{process.stdout.write('INTENT_COMMITTED\\n');return new Promise(()=>{})}}
    const room=await openRoom({directory:process.argv[1],mode:'protocol-fixture',providers:{neon:stalled,claude:stalled,codex:stalled}})
    await room.dispatch({type:'select',seat:'neon',model:'test-neon',effort:'test-high',revision:0})
    await room.dispatch({type:'start',text:'crash after intent',revision:1})
    setInterval(()=>{},1000)
  `
  const child=spawn(process.execPath,['--input-type=module','-e',program,directory],{stdio:['ignore','pipe','pipe']})
  t.after(()=>child.kill('SIGKILL'))
  const exited=once(child,'exit')
  const gate=await Promise.race([once(child.stdout,'data').then(([s])=>s.toString()),exited.then(()=> 'exited')])
  assert.match(gate,/INTENT_COMMITTED/)
  child.kill('SIGKILL');await exited
  const calls=[]
  const reopened=await openRoom({directory,mode:'protocol-fixture',providers:fake(calls)})
  t.after(()=>reopened.close())
  assert.equal((await reopened.snapshot()).task.state,'interrupted_needs_review')
  await reopened.whenIdle()
  await assert.rejects(command(reopened,{type:'continue'}),/不能继续/)
  assert.equal(calls.length,0)
  assert.equal((await reopened.snapshot()).events.filter(e=>e.kind==='dispatch').length,1)
})
test('restart between seats preserves completed receipts and requires explicit continue for the next seat',async t=>{
  const directory=await temporary(t)
  const calls=[]
  let holdNext=false
  let reached
  const atGate=new Promise(resolve=>{reached=resolve})
  const providers=fake(calls,(seat,input,out)=>{
    if (seat==='neon') holdNext=true
    return {...out,selectionEvidence:{model:'response',effort:'session'}}
  })
  providers.claude.inspect=async ()=>{
    if (holdNext) { reached(); return new Promise(()=>{}) }
    return inspect()
  }
  const opts={directory,mode:'protocol-fixture',providers}
  const room=await openRoom(opts)
  await start(room); await atGate
  holdNext=false
  await room.close()
  const restored=await openRoom(opts)
  const saved=await restored.snapshot()
  assert.equal(saved.task.seat,'claude')
  assert.equal(saved.task.opId,null)
  assert.equal(saved.task.state,'interrupted_needs_review')
  assert.deepEqual(saved.events.find(e=>e.kind==='receipt').selectionEvidence,{model:'response',effort:'session'})
  assert.deepEqual(calls.map(c=>c.seat),['neon'])
  await command(restored,{type:'continue'})
  await restored.whenIdle()
  assert.equal((await restored.snapshot()).task.state,'completed')
  assert.deepEqual(calls.map(c=>c.seat),seats)
  await restored.close()
})
test('a provider-reported downgrade preserves the manual choice and blocks the next seat', async t=>{
  const directory=await temporary(t)
  const calls=[]
  const room=await openRoom({directory,mode:'protocol-fixture',providers:fake(calls,(seat,input,out)=>({...out,effort:'low'}))})
  t.after(()=>room.close())
  await start(room); await room.whenIdle()
  const state=await room.snapshot()
  assert.match(state.task.reason,/型号或档位/)
  assert.equal(state.task.state,'interrupted_needs_review')
  assert.deepEqual(state.selections.neon,selection('neon'))
  assert.deepEqual(calls.map(c=>c.seat),['neon'])
  assert(!state.events.some(e=>e.kind==='receipt'))
})
test('live mode needs model and effort stated before a send and keeps the reported and requested sources apart',async t=>{
  const directory=await temporary(t)
  const providers=fake([])
  let evidence={model:'request'}
  let calls=0
  providers.neon.authorize=async ({taskId,opId,selection})=>({
    provider:'neon', taskId,opId,...selection,nativeSessionId:'one',selectionEvidence:evidence,
    async execute(){
      calls++
      return {taskId,opId,model:selection.model,text:'body',nativeSessionId:'one',selectionEvidence:{model:'response'}}
    },
  })
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await start(room); await room.whenIdle()
  assert.equal((await room.snapshot()).task.state,'blocked')
  assert.equal(calls,0)
  evidence={model:'request',effort:'request'}
  await command(room,{type:'continue'}); await room.whenIdle()
  const receipt=(await room.snapshot()).events.find(e=>e.kind==='receipt')
  assert.deepEqual(receipt.selectionEvidence,{model:'response',effort:'request'})
  assert.deepEqual(receipt.resultSelectionEvidence,{model:'response',effort:'unknown'})
  assert.equal(calls,1)
})
test('live mode stops when the reply does not report its model or the seat says the reply cannot be used',async t=>{
  for (const [reply,reason] of [[{text:'body'},/没有报告实际应答的型号/],[{stopped:'应答型号与手选不符'},/回复不能采用：应答型号与手选不符/]]) {
    const directory=await temporary(t)
    const providers=fake([])
    providers.neon.authorize=async ({taskId,opId,selection})=>({
      provider:'neon',taskId,opId,...selection,nativeSessionId:'one',selectionEvidence:{model:'request',effort:'request'},
      async execute(){return {taskId,opId,nativeSessionId:'one',...reply}},
    })
    const room=await openRoom({directory,providers})
    t.after(()=>room.close())
    await start(room); await room.whenIdle()
    const state=await room.snapshot()
    assert.equal(state.task.state,'interrupted_needs_review')
    assert.match(state.task.reason,reason)
    assert.equal(state.events.filter(e=>e.kind==='dispatch').length,1)
    assert(!state.events.some(e=>e.kind==='receipt'))
    await assert.rejects(command(room,{type:'continue'}),/不能继续/)
  }
})
test('after reopening, a seat that has since sent is no longer shown with its earlier stop',async t=>{
  const directory=await temporary(t)
  const providers=fake([])
  let login=false
  providers.neon.probe=async()=>login ? {state:'ready',facts:{}} : {state:'blocked',code:'not_logged_in',reason:'未登录'}
  providers.neon.authorize=async ({taskId,opId,selection})=>({
    provider:'neon',taskId,opId,...selection,nativeSessionId:'one',selectionEvidence:{model:'request',effort:'request'},
    async execute(){return {taskId,opId,nativeSessionId:'one',model:selection.model,text:'body',selectionEvidence:{model:'response',effort:'request'}}},
  })
  let room=await openRoom({directory,providers})
  await command(room,{type:'select',seat:'neon',...selection('neon')})
  await command(room,{type:'ask',seat:'neon',text:'first'}); await room.whenIdle()
  assert.equal((await room.snapshot()).providers.neon.code,'not_logged_in')
  login=true
  await command(room,{type:'continue'}); await room.whenIdle()
  assert.equal((await room.snapshot()).task.state,'completed')
  await room.close()
  room=await openRoom({directory,providers})
  t.after(()=>room.close())
  assert.equal((await room.snapshot()).providers.neon.state,'ready')
})
test('a seat continues its last session and is given only what it has not seen; a new choice or a reset starts over',async t=>{
  const directory=await temporary(t)
  const providers=fake([])
  const seen=[]
  let serial=0
  for (const seat of seats) {
    providers[seat].probe=async({resumeSessionId})=>{seen.push([seat,'probe',resumeSessionId ?? null]);return {state:'ready',facts:{}}}
    providers[seat].authorize=async ({taskId,opId,selection,resumeSessionId})=>{
      const nativeSessionId=resumeSessionId ?? 's'+(++serial)
      return {provider:seat,taskId,opId,...selection,nativeSessionId,resumed:Boolean(resumeSessionId),selectionEvidence:{model:'request',effort:'request'},
        async execute({text,context}){
          seen.push([seat,'turn',nativeSessionId,context.lines.map(l=>(l.to ? l.author+'>'+l.to : l.author)+':'+l.text)])
          return {taskId,opId,nativeSessionId,model:selection.model,text:'reply to '+text,selectionEvidence:{model:'response',effort:'request'}}}}
    }
  }
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  const ask=async(seat,text)=>{await command(room,{type:'ask',seat,text}); await room.whenIdle()}
  await choose(room)
  await command(room,{type:'note',text:'hello all'})
  await ask('claude','first')
  await command(room,{type:'note',text:'a note'})
  await ask('codex','for codex')
  assert.deepEqual((await room.snapshot()).sessions,{neon:{continues:false},claude:{continues:true},codex:{continues:true}})
  await ask('claude','second')
  assert.deepEqual(seen.filter(s=>s[0]==='claude'),[
    ['claude','probe',null],['claude','turn','s1',['yan:hello all']],
    ['claude','probe','s1'],['claude','turn','s1',['yan:a note','yan>codex:for codex','codex:reply to for codex']]])
  assert.deepEqual(seen.find(s=>s[0]==='codex' && s[1]==='turn')[3],['yan:hello all','yan>claude:first','claude:reply to first','yan:a note'])
  const dispatches=()=>room.snapshot().then(s=>s.events.filter(e=>e.kind==='dispatch'))
  assert.deepEqual((await dispatches()).map(e=>[e.resumed,e.contextLines]),[[undefined,1],[undefined,4],[true,3]])

  await command(room,{type:'reset',seat:'claude'})
  assert.equal((await room.snapshot()).sessions.claude.continues,false)
  const before=(await room.snapshot()).revision
  await command(room,{type:'reset',seat:'claude'})
  assert.equal((await room.snapshot()).revision,before)
  await ask('claude','third')
  assert.deepEqual(seen.at(-2),['claude','probe',null])
  assert.equal(seen.at(-1)[2],'s3')
  assert.ok(seen.at(-1)[3].includes('claude:reply to first'))

  await command(room,{type:'select',seat:'codex',model:'test-codex-2',effort:'test-high'})
  assert.equal((await room.snapshot()).sessions.codex.continues,false)
})
test('a turn that was sent but left without a reply ends that session for the seat',async t=>{
  const directory=await temporary(t)
  const providers=fake([])
  let fail=false, serial=0
  const started=[]
  providers.neon.authorize=async ({taskId,opId,selection,resumeSessionId})=>{
    const nativeSessionId=resumeSessionId ?? 'n'+(++serial)
    started.push([nativeSessionId,Boolean(resumeSessionId)])
    return {provider:'neon',taskId,opId,...selection,nativeSessionId,resumed:Boolean(resumeSessionId),selectionEvidence:{model:'request',effort:'request'},
      async execute(){return fail ? {taskId,opId,nativeSessionId,stopped:'出现了工具调用'}
        : {taskId,opId,nativeSessionId,model:selection.model,text:'body',selectionEvidence:{model:'response',effort:'request'}}}}
  }
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  const ask=async text=>{await command(room,{type:'ask',seat:'neon',text}); await room.whenIdle()}
  await choose(room)
  await ask('one')
  fail=true
  await ask('two')
  assert.equal((await room.snapshot()).task.state,'interrupted_needs_review')
  assert.equal((await room.snapshot()).sessions.neon.continues,false)
  await command(room,{type:'abort'})
  fail=false
  await ask('three')
  await ask('four')
  assert.deepEqual(started,[['n1',false],['n1',true],['n2',false],['n2',true]])
})
test('a seat that cannot find its earlier session reports nothing sent and starts over next time',async t=>{
  const directory=await temporary(t)
  const providers=fake([])
  let lose=false
  providers.neon.authorize=async ({taskId,opId,selection,resumeSessionId})=>({
    provider:'neon',taskId,opId,...selection,nativeSessionId:resumeSessionId ?? 'one',resumed:Boolean(resumeSessionId),selectionEvidence:{model:'request',effort:'request'},
    async execute(){return lose && resumeSessionId ? {taskId,opId,nativeSessionId:resumeSessionId,stopped:'找不到要接续的会话',sessionLost:true}
      : {taskId,opId,nativeSessionId:resumeSessionId ?? 'one',model:selection.model,text:'body',selectionEvidence:{model:'response',effort:'request'}}},
  })
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'ask',seat:'neon',text:'one'}); await room.whenIdle()
  lose=true
  await command(room,{type:'ask',seat:'neon',text:'two'}); await room.whenIdle()
  const state=await room.snapshot()
  assert.equal(state.task.state,'interrupted_needs_review')
  assert.match(state.task.reason,/没有发出：找不到要接续的会话/)
  assert.deepEqual([state.events.at(-1).kind,state.events.at(-1).actor],['session','system'])
  assert.equal(state.sessions.neon.continues,false)
  await command(room,{type:'abort'})
  await command(room,{type:'ask',seat:'neon',text:'three'}); await room.whenIdle()
  assert.equal((await room.snapshot()).task.state,'completed')
})
test('the credits setting is per seat, off by default, kept across reopening and handed to that seat only',async t=>{
  const directory=await temporary(t)
  const providers=fake([])
  const seen=[]
  for (const seat of seats) {
    providers[seat].probe=async({allowCredits})=>{seen.push([seat,'probe',allowCredits]);return {state:'ready',facts:{}}}
    providers[seat].authorize=async ({taskId,opId,selection,allowCredits})=>{
      seen.push([seat,'authorize',allowCredits])
      return {provider:seat,taskId,opId,...selection,nativeSessionId:'s-'+seat,selectionEvidence:{model:'request',effort:'request'},
        async execute(){return {taskId,opId,nativeSessionId:'s-'+seat,model:selection.model,text:'body',selectionEvidence:{model:'response',effort:'request'}}}}
    }
  }
  let room=await openRoom({directory,providers})
  await choose(room)
  assert.deepEqual((await room.snapshot()).credits,{neon:false,claude:false,codex:false})
  await assert.rejects(command(room,{type:'credits',seat:'codex',allow:'yes'}),/额度设置/)
  await command(room,{type:'credits',seat:'codex',allow:true})
  const before=(await room.snapshot()).revision
  await command(room,{type:'credits',seat:'codex',allow:true})
  assert.equal((await room.snapshot()).revision,before)
  await room.close()
  room=await openRoom({directory,providers})
  t.after(()=>room.close())
  assert.deepEqual((await room.snapshot()).credits,{neon:false,claude:false,codex:true})
  await command(room,{type:'ask',seat:'neon',text:'one'}); await room.whenIdle()
  await command(room,{type:'ask',seat:'codex',text:'two'}); await room.whenIdle()
  assert.deepEqual(seen,[['neon','probe',false],['neon','authorize',false],['codex','probe',true],['codex','authorize',true]])
  const dispatches=(await room.snapshot()).events.filter(e=>e.kind==='dispatch')
  assert.deepEqual(dispatches.map(e=>e.allowCredits),[undefined,true])
  assert.equal((await room.snapshot()).events.find(e=>e.kind==='credits').actor,'yan')
})
test('live receipt keeps the route the seat observed and drops anything that is not a plain reading',async t=>{
  const directory=await temporary(t)
  const providers=fake([])
  providers.neon.authorize=async ({taskId,opId,selection})=>({
    provider:'neon',taskId,opId,...selection,nativeSessionId:'one',selectionEvidence:{model:'request',effort:'request'},
    async execute(){return {taskId,opId,nativeSessionId:'one',model:selection.model,text:'body',selectionEvidence:{model:'response',effort:'request'},
      route:{limitWindow:'five_hour',usingOverage:false,speed:null,nested:{secret:1},long:'x'.repeat(200)}}},
  })
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await start(room); await room.whenIdle()
  const receipt=(await room.snapshot()).events.find(e=>e.kind==='receipt')
  assert.deepEqual(receipt.route,{limitWindow:'five_hour',usingOverage:false,speed:null})
})
test('a claimed native observation with its value missing cannot fall back to preflight',async t=>{
  const directory=await temporary(t)
  const providers=fake([])
  providers.neon.authorize=async ({taskId,opId,selection})=>({
    provider:'neon',taskId,opId,...selection,nativeSessionId:'session',selectionEvidence:{model:'session',effort:'session'},
    async execute(){return {taskId,opId,model:selection.model,nativeSessionId:'session',text:'body',selectionEvidence:{model:'response',effort:'response'}}},
  })
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await start(room); await room.whenIdle()
  const state=await room.snapshot()
  assert.equal(state.task.state,'interrupted_needs_review')
  assert(!state.events.some(e=>e.kind==='receipt'))
})
test('a late result from an aborted unknown operation cannot attach to a new task',async t=>{
  const directory=await temporary(t)
  const calls=[]
  let started,late
  const startedWork = new Promise(resolve=>{started=resolve})
  const providers=fake(calls,(seat,input,out)=>{
    if (input.text==='old') return new Promise(resolve=>{late=()=>resolve({...out,text:'late-old-only'});started()})
    return {...out,text:'new-task-only'}
  })
  const room=await openRoom({directory,mode:'protocol-fixture',providers})
  t.after(()=>room.close())
  await choose(room); await command(room,{type:'start',text:'old'}); await startedWork
  const stopped=await room.disconnect()
  await command(room,{type:'abort'})
  await command(room,{type:'start',text:'new'})
  late()
  await room.whenIdle()
  const state=await room.snapshot()
  assert.equal(state.task.state,'completed')
  assert.notEqual(state.task.id,stopped.task.id)
  assert(!state.events.some(e=>e.kind==='artifact' && e.taskId===stopped.task.id))
  assert.deepEqual(state.events.filter(e=>e.kind==='artifact').map(e=>[e.taskId,e.text]),
    seats.map(()=>[state.task.id,'new-task-only']))
})
test('a damaged durable receipt referencing the wrong artifact prevents restore',async t=>{
  const directory=await temporary(t)
  const opts={directory,mode:'protocol-fixture',providers:fake([])}
  const room=await openRoom(opts)
  await start(room); await room.whenIdle()
  const receipt=(await room.snapshot()).events.find(e=>e.kind==='receipt')
  await room.close()
  const db=new DatabaseSync(join(directory,'room.sqlite'))
  try {
    receipt.refs[1]='evt-1'
    db.prepare('UPDATE events SET body=? WHERE seq=?').run(JSON.stringify(receipt),receipt.seq)
  } finally { db.close() }
  await assert.rejects(openRoom(opts),/回执未关联/)
})
test('a room-level selection inserted during a turn preserves earlier native sessions and handoff references',async t=>{
  const directory=await temporary(t)
  const calls=[]
  let started,finish
  const working=new Promise(resolve=>{started=resolve})
  const providers=fake(calls,(seat,input,out)=>{
    if (seat==='claude') return new Promise(resolve=>{finish=()=>resolve(out);started()})
    return out
  })
  const opts={directory,mode:'protocol-fixture',providers}
  const room=await openRoom(opts)
  await start(room); await working
  const changed=await command(room,{type:'select',seat:'codex',model:'test-codex-updated',effort:'test-low'})
  const selected=changed.events.at(-1)
  assert.equal(selected.kind,'selection')
  assert.equal(selected.taskId,null)
  finish(); await room.whenIdle()
  const state=await room.snapshot()
  const events=state.events.filter(e=>e.taskId===state.task.id)
  const products=events.filter(e=>e.kind==='artifact')
  assert.equal(products.length,3)
  for (const e of events.filter(e=>e.seq>selected.seq)) {
    assert.equal(e.native_session_map.neon,'test-session-neon')
    assert.equal(e.native_session_map.claude,'test-session-claude')
  }
  assert.deepEqual(events.filter(e=>e.kind==='handoff').map(e=>e.handoff_refs),products.slice(0,2).map(p=>[p.event_id]))
  assert.deepEqual(products[2].refs,[events[0].event_id,products[0].event_id,products[1].event_id])
  assert.deepEqual(calls[2].selection,{model:'test-codex-updated',effort:'test-low'})
  await room.close()
  const reopened=await openRoom(opts)
  assert.deepEqual((await reopened.snapshot()).events,state.events)
  await reopened.close()
})
test('room notes preserve raw text without waking an agent before or during a live task',async t=>{
  const directory=await temporary(t)
  const calls=[]
  let started,finish
  const working=new Promise(resolve=>{started=resolve})
  const providers=fake(calls,(seat,input,out)=>{
    if (seat==='neon') return new Promise(resolve=>{finish=()=>resolve(out);started()})
    return out
  })
  const opts={directory,mode:'protocol-fixture',providers}
  const room=await openRoom(opts)
  const note='  @Claude 仅留在群里的备忘\n  '
  let state=await command(room,{type:'note',text:note})
  await room.whenIdle()
  assert.equal(state.task,null)
  assert.equal(calls.length,0)
  assert.equal(state.events[0].text,note)
  await start(room); await working
  const task=(await room.snapshot()).task
  state=await command(room,{type:'note',text:'运行中\n@Codex'})
  assert.deepEqual(state.task,task)
  assert.equal(calls.length,1)
  finish(); await room.whenIdle()
  state=await room.snapshot()
  assert.equal(state.task.state,'completed')
  assert.deepEqual(calls.map(c=>c.seat),seats)
  assert(calls.every(c=>c.text==='  preserve\noriginal  '))
  const notes=state.events.filter(e=>e.kind==='message')
  assert.deepEqual(notes.map(e=>e.text),[note,'运行中\n@Codex'])
  assert(notes.every(e=>e.actor==='yan' && e.taskId===null && e.task_id===null && e.opId===null && e.seat===null))
  await room.close()
  const restored=await openRoom(opts)
  assert.deepEqual((await restored.snapshot()).events,state.events)
  await restored.close()
})
test('explicit pause before first intent preserves the option to continue, with no automatic dispatch',async t=>{
  const directory=await temporary(t)
  const calls=[]
  const room=await openRoom({directory,mode:'protocol-fixture',providers:fake(calls)})
  t.after(()=>room.close())
  await assert.rejects(command(room,{type:'pause'}),/没有可暂停/)
  await choose(room)
  const startState=await command(room,{type:'start',text:'not submitted'})
  const stop=await room.dispatch({type:'pause',revision:startState.revision})
  await room.whenIdle()
  assert.equal(stop.task.opId,null)
  assert.equal(stop.task.state,'interrupted_needs_review')
  assert.equal(calls.length,0)
  await command(room,{type:'continue'}); await room.whenIdle()
  assert.equal((await room.snapshot()).task.state,'completed')
})
test('explicit pause after submission records unknown remote outcome and never repeats the call',async t=>{
  const directory=await temporary(t)
  let started,finish
  const working=new Promise(resolve=>{started=resolve})
  const calls=[]
  const room=await openRoom({directory,mode:'protocol-fixture',providers:fake(calls,(_seat,input,out)=>new Promise(resolve=>{
    started();finish=()=>resolve(out)
  }))})
  t.after(()=>room.close())
  await start(room);await working
  const stop=await command(room,{type:'pause'})
  assert.match(stop.task.reason,/远端取消与原提交结果未确认/)
  assert.equal(stop.task.state,'interrupted_needs_review')
  assert(stop.task.opId)
  finish();await room.whenIdle()
  await assert.rejects(command(room,{type:'continue'}),/不能继续/)
  assert.equal(calls.length,1)
  assert.equal((await room.snapshot()).events.filter(e=>e.kind==='receipt').length,0)
})
test('direct questions target only the named seat and retain a single receipt without handoff on reopen', async t=>{
  const directory=await temporary(t)
  const calls=[]
  const opts={directory,mode:'protocol-fixture',providers:fake(calls)}
  const room=await openRoom(opts)
  await assert.rejects(command(room,{type:'ask',seat:'other',text:'?' }),/请选择/)
  for (const seat of ['codex','claude','neon']) {
    await command(room,{type:'select',seat,...selection(seat)})
    await command(room,{type:'ask',seat,text:'  direct question to '+seat+'\n'})
    await room.whenIdle()
    const {events,task}=await room.snapshot()
    assert.equal(task.scope,'single')
    assert.equal(task.state,'completed')
    assert.equal(task.seat,seat)
    const turns=events.filter(e=>e.taskId===task.id)
    assert.deepEqual(turns.map(e=>e.kind),['original','dispatch','artifact','receipt','complete'])
    assert(turns.every(e=>e.seat===seat))
    assert.equal(calls.at(-1).text,turns[0].text)
    assert.deepEqual(calls.at(-1).handoffs,[])
  }
  assert.deepEqual(calls.map(c=>c.seat),['codex','claude','neon'])
  const saved=await room.snapshot()
  await room.close()
  const restored=await openRoom(opts)
  assert.deepEqual((await restored.snapshot()).events,saved.events)
  assert.equal((await restored.snapshot()).task.scope,'single')
  await restored.close()
})
test('unverified or interrupted direct operation never auto-starts another seat or replays on continue',async t=>{
  const directory=await temporary(t)
  const calls=[]
  const providers=fake(calls,()=>{throw new Error('test transport disconnected')})
  const opts={directory,mode:'protocol-fixture',providers}
  const room=await openRoom(opts)
  await command(room,{type:'ask',seat:'claude',text:'isolated'})
  await room.whenIdle()
  assert.equal((await room.snapshot()).task.state,'blocked')
  await command(room,{type:'select',seat:'claude',...selection('claude')})
  assert.equal(calls.length,0)
  await command(room,{type:'continue'});await room.whenIdle()
  await room.close()
  const restored=await openRoom(opts)
  const state=await restored.snapshot()
  assert.equal(state.task.scope,'single')
  assert.equal(state.task.state,'interrupted_needs_review')
  await assert.rejects(command(restored,{type:'continue'}),/不能继续/)
  assert.deepEqual(calls.map(c=>c.seat),['claude'])
  assert(!state.events.some(e=>e.kind==='receipt'||e.kind==='handoff'))
  await restored.close()
})

test('a blocked relay permits an independent seat check and remains resumable without replay after reopening',async t=>{
  const directory=await temporary(t)
  const probes=[]
  const providers=Object.fromEntries(seats.map(seat=>[seat,{
    inspect:async()=>({provider:seat,state:'blocked',code:'not_checked',reason:'尚未点名'}),
    probe:async()=>{probes.push(seat);return {provider:seat,state:'blocked',code:'not_entitled',reason:'当前订阅未确认'}}
  }]))
  let room=await openRoom({directory,providers})
  try {
    await start(room)
    await room.whenIdle()
    const relay=(await room.snapshot()).task
    assert.equal(relay.state,'blocked')
    await command(room,{type:'ask',seat:'claude',text:'independent question'})
    await room.whenIdle()
    const done=await room.snapshot()
    assert.deepEqual(done.task,relay)
    assert.equal(done.events.at(-1).code,'not_entitled')
    assert.equal(done.events.at(-1).seat,'claude')
    assert.equal(done.events.filter(e=>e.kind==='dispatch').length,0)
    await room.close()
    room=await openRoom({directory,providers})
    const restored=await room.snapshot()
    assert.deepEqual(restored.task,relay)
    assert.equal(restored.providers.claude.code,'not_entitled')
    assert.equal(restored.providers.neon.code,'not_entitled')
    assert.deepEqual(probes,['neon','claude'])
  } finally {await room.close()}
})

test('new native seat check keeps its live session private through one receipt and releases it',async t=>{
  const directory=await temporary(t)
  const calls=[]
  const expected=selection('claude')
  const sources={model:'session',effort:'session'}
  const providers={claude:{inspect,async probe(){
    calls.push('probe')
    return {state:'ready',facts:{},dispose:async()=>{calls.push('close')},async authorize({taskId,opId,selection:choice}){
      calls.push('authorize')
      return {provider:'claude',taskId,opId,...choice,nativeSessionId:'test-native-session',selectionEvidence:sources,async execute(){
        calls.push('execute');return {taskId,opId,nativeSessionId:'test-native-session',...choice,selectionEvidence:sources,text:'synthetic'}
      }}
    }}
  }}}
  const room=await openRoom({directory,providers});t.after(()=>room.close())
  await command(room,{type:'select',seat:'claude',...expected})
  assert.deepEqual(calls,[])
  await command(room,{type:'ask',seat:'claude',text:'synthetic'})
  await room.whenIdle()
  const snapshot=await room.snapshot()
  assert.equal(snapshot.task.state,'completed')
  assert.deepEqual(calls,['probe','authorize','execute','close'])
  assert.equal(snapshot.events.filter(e=>e.kind==='receipt').length,1)
  assert.equal(snapshot.providers.claude.authorize,undefined)
})

// ---- discussion rounds, live text, catalogues and quota readings ----
function liveProviders(replies = {}) {
  const providers = fake([])
  const seen = []
  for (const seat of seats) {
    providers[seat].probe = async ({selection}) => selection ? {state:'ready',facts:{quota:seat === 'codex' ? '额度窗口已用 50%' : undefined}} : {state:'blocked',code:'selection_required',reason:'未选择'}
    providers[seat].authorize = async ({taskId,opId,selection,scope}) => ({provider:seat,taskId,opId,...selection,nativeSessionId:'s-'+seat,
      selectionEvidence:{model:'request',effort:'request'},
      async execute({text,handoffs,context,onText}) {
        seen.push({seat,scope,text,handoffs:handoffs.map(h=>h.seat+':'+h.text),context:context?.lines.map(l=>l.author+':'+l.text)})
        onText('部分')
        const reply = typeof replies[seat] === 'function' ? replies[seat]() : replies[seat] ?? 'reply from '+seat
        return {taskId,opId,nativeSessionId:'s-'+seat,model:selection.model,text:reply,selectionEvidence:{model:'response',effort:'request'},
          route:seat === 'claude' ? {quota:'5 小时窗口已用 30%'} : undefined}
      }})
  }
  return {providers, seen}
}
test('with seats set to take part, a room message opens a round among them in seat order; PASS replies stay out of the record',async t=>{
  const directory=await temporary(t)
  const {providers,seen}=liveProviders({neon:'PASS',claude:'我补充一点',codex:'**PASS**'})
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'note',text:'只是记录'})
  assert.equal((await room.snapshot()).events.at(-1).kind,'message')
  assert.equal(seen.length,0)
  await assert.rejects(command(room,{type:'auto',seat:'claude',enabled:'yes'}),/主动发言设置/)
  for (const seat of seats) await command(room,{type:'auto',seat,enabled:true})
  assert.deepEqual((await room.snapshot()).auto,{neon:true,claude:true,codex:true})
  await command(room,{type:'note',text:'大家怎么看？'})
  await room.whenIdle()
  const state=await room.snapshot()
  assert.equal(state.task.state,'completed')
  const original=state.events.findLast(e=>e.kind==='original')
  assert.deepEqual([original.scope,original.members,original.actor],['round',['neon','claude','codex'],'yan'])
  assert.deepEqual(seen.map(s=>[s.seat,s.scope]),[['neon','round'],['claude','round'],['codex','round']])
  assert.deepEqual(seen[2].handoffs,['claude:我补充一点'])
  assert.deepEqual(state.events.filter(e=>e.kind==='artifact').map(e=>[e.seat,e.passed ?? false]),[['neon',true],['claude',false],['codex',true]])
  assert.equal(state.events.at(-1).text,'本轮讨论结束。')
  await command(room,{type:'auto',seat:'neon',enabled:false})
  await command(room,{type:'ask',seat:'neon',text:'单独问你'}); await room.whenIdle()
  assert.deepEqual(seen.at(-1).context,['yan:只是记录','yan:大家怎么看？','claude:我补充一点'])
})
test('a seat that cannot take part is passed over in a round without stopping the others, and a message during a task waits for its round',async t=>{
  const directory=await temporary(t)
  const {providers,seen}=liveProviders()
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await command(room,{type:'select',seat:'claude',...selection('claude')})
  for (const seat of ['neon','claude']) await command(room,{type:'auto',seat,enabled:true})
  await command(room,{type:'note',text:'hi'}); await room.whenIdle()
  const state=await room.snapshot()
  assert.equal(state.task.state,'completed')
  const skipped=state.events.find(e=>e.kind==='skipped')
  assert.deepEqual([skipped.seat,skipped.code],['neon','selection_required'])
  assert.match(skipped.text,/^本轮未参与：/)
  assert.deepEqual(seen.map(s=>s.seat),['claude'])
  assert.equal(state.events.filter(e=>e.kind==='dispatch').length,1)

  let release, held=false
  providers.claude.authorize=async ({taskId,opId,selection})=>({provider:'claude',taskId,opId,...selection,nativeSessionId:'x',selectionEvidence:{model:'request',effort:'request'},
    execute:()=>{
      const reply={taskId,opId,nativeSessionId:'x',model:selection.model,text:'late',selectionEvidence:{model:'response',effort:'request'}}
      if (held) return reply
      held=true
      return new Promise(resolve=>{release=()=>resolve(reply)})
    }})
  await command(room,{type:'ask',seat:'claude',text:'long one'})
  while(!release) await new Promise(r=>setTimeout(r,5))
  await command(room,{type:'note',text:'while busy'})
  const waiting=await room.snapshot()
  assert.deepEqual([waiting.events.at(-1).kind,waiting.queue.length,waiting.queue[0].request.type],['queued',1,'round'])
  release(); await room.whenIdle()
  const done=await room.snapshot()
  const round=done.events.findLast(e=>e.kind==='original')
  assert.deepEqual([round.scope,round.text,round.fromQueue],['round','while busy',waiting.events.at(-1).event_id])
  assert.deepEqual([done.task.state,done.queue.length],['completed',0])
})
test('the reply being generated is shown live and dropped once the turn ends; quota readings are kept per seat',async t=>{
  const directory=await temporary(t)
  const {providers}=liveProviders()
  let resume
  providers.claude.authorize=async ({taskId,opId,selection})=>({provider:'claude',taskId,opId,...selection,nativeSessionId:'x',selectionEvidence:{model:'request',effort:'request'},
    async execute({onText}){onText('正在');onText('正在写');await new Promise(r=>{resume=r})
      return {taskId,opId,nativeSessionId:'x',model:selection.model,text:'正在写完',selectionEvidence:{model:'response',effort:'request'},route:{quota:'5 小时窗口已用 30%'}}}})
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'ask',seat:'claude',text:'x'})
  while(!resume) await new Promise(r=>setTimeout(r,5))
  const during=await room.snapshot()
  assert.deepEqual([during.live.seat,during.live.text,during.live.opId],['claude','正在写',during.task.opId])
  assert.equal(during.events.some(e=>e.text==='正在写'),false)
  resume(); await room.whenIdle()
  const after=await room.snapshot()
  assert.equal(after.live,null)
  assert.equal(after.quotas.claude.quota,'5 小时窗口已用 30%')
  assert.ok(after.events.every(e=>typeof e.at==='string'))
  await command(room,{type:'ask',seat:'codex',text:'y'}); await room.whenIdle()
  assert.equal((await room.snapshot()).quotas.codex.quota,'额度窗口已用 50%')
  await room.close()
  const reopened=await openRoom({directory,providers})
  t.after(()=>reopened.close())
  assert.equal((await reopened.snapshot()).quotas.claude.quota,'5 小时窗口已用 30%')
})
test('model catalogues are read on request, cleaned, cached and never written to the ledger',async t=>{
  const directory=await temporary(t)
  const providers=fake([])
  let reads=0
  providers.claude.catalog=async()=>{reads++;return [{model:'m-1',label:'一号',efforts:['low','high'],defaultEffort:'high'},{model:'',efforts:['x']},{model:'m-2',efforts:[]},{model:'m-3',efforts:['max'],defaultEffort:'low'}]}
  providers.codex.catalog=async()=>{throw new Error('offline')}
  providers.neon.catalog=async()=>null
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  assert.deepEqual((await room.snapshot()).catalogs,{neon:null,claude:null,codex:null})
  const after=await room.dispatch({type:'catalog',seat:'claude',refresh:false,revision:999})
  assert.deepEqual(after.catalogs.claude.items,[{model:'m-1',label:'一号',efforts:['low','high'],defaultEffort:'high'},{model:'m-3',label:'m-3',efforts:['max']}])
  await room.dispatch({type:'catalog',seat:'claude',refresh:false,revision:0})
  assert.equal(reads,1)
  await room.dispatch({type:'catalog',seat:'claude',refresh:true,revision:0})
  assert.equal(reads,2)
  assert.match((await room.dispatch({type:'catalog',seat:'codex',refresh:false,revision:0})).catalogs.codex.error,/没有从官方客户端读到/)
  assert.match((await room.dispatch({type:'catalog',seat:'neon',refresh:false,revision:0})).catalogs.neon.error,/不读取型号目录/)
  await assert.rejects(room.dispatch({type:'catalog',seat:'gpt',refresh:false,revision:0}),/请选择席位/)
  assert.equal((await room.snapshot()).revision,0)
})
test('PASS is recognised only when it is the whole reply',async()=>{
  const {isPass}=await import('./room.mjs')
  for (const text of ['PASS','pass','  PASS.','**PASS**','`PASS`','“PASS”','PASS。']) assert.equal(isPass(text),true,text)
  for (const text of ['PASS，不过我想补充','I pass the ball','','通过','PASSING']) assert.equal(isPass(text),false,text)
})

// ---- queue, seat-to-seat mentions, file access ----
function scripted(replies) {
  // Each seat answers from its own list in turn; a function answer can hold the turn open.
  const providers=fake([])
  const turns=[]
  for (const seat of seats) {
    const list=replies[seat] ?? []
    providers[seat].probe=async()=>({state:'ready',facts:{}})
    providers[seat].authorize=async ({taskId,opId,selection,access})=>{
      const session='s-'+seat+'-'+opId
      return {provider:seat,taskId,opId,...selection,nativeSessionId:session,
      selectionEvidence:{model:'request',effort:'request'},
      async execute(input){
        turns.push({seat,text:input.text,scope:input.scope,mentions:input.mentions,access:input.access ?? access})
        const answer=list.shift() ?? 'ok from '+seat
        const text=typeof answer==='function' ? await answer(input) : answer
        return {taskId,opId,nativeSessionId:session,model:selection.model,text,selectionEvidence:{model:'response',effort:'request'},
          ...(seat==='claude' ? {activity:['读取 notes.md','修改 plan.md', 42]} : {})}
      }}}
  }
  return {providers,turns}
}
test('requests made while a task runs wait in line, can be cancelled, and start in order',async t=>{
  const directory=await temporary(t)
  let release
  const {providers,turns}=scripted({claude:[()=>new Promise(r=>{release=()=>r('first done')})]})
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'ask',seat:'claude',text:'one'})
  while(!release) await new Promise(r=>setTimeout(r,5))
  await command(room,{type:'ask',seat:'codex',text:'two'})
  await command(room,{type:'start',text:'three'})
  await command(room,{type:'ask',seat:'neon',text:'four'})
  const waiting=await room.snapshot()
  assert.deepEqual(waiting.queue.map(q=>[q.request.type,q.request.text]),[['ask','two'],['start','three'],['ask','four']])
  await command(room,{type:'unqueue',id:waiting.queue[1].id})
  await assert.rejects(command(room,{type:'unqueue',id:waiting.queue[1].id}),/不在排队中/)
  release(); await room.whenIdle()
  const done=await room.snapshot()
  assert.deepEqual(turns.map(t=>t.seat+':'+t.text),['claude:one','codex:two','neon:four'])
  assert.deepEqual([done.queue.length,done.task.state],[0,'completed'])
  assert.equal(done.events.find(e=>e.kind==='unqueued').actor,'yan')
})
test('an aborted running task lets the queue go on; after reopening, the queue waits for an explicit start',async t=>{
  const directory=await temporary(t)
  const slow=input=>new Promise(r=>input.signal.addEventListener('abort',()=>r('late'),{once:true}))
  const {providers,turns}=scripted({claude:[slow,slow]})
  let room=await openRoom({directory,providers})
  await choose(room)
  await command(room,{type:'ask',seat:'claude',text:'slow'})
  while(!turns.length) await new Promise(r=>setTimeout(r,5))
  await command(room,{type:'ask',seat:'codex',text:'next'})
  await command(room,{type:'abort'}); await room.whenIdle()
  assert.deepEqual(turns.map(t=>t.seat),['claude','codex'])
  await command(room,{type:'ask',seat:'claude',text:'slow again'})
  while(turns.length<3) await new Promise(r=>setTimeout(r,5))
  await command(room,{type:'ask',seat:'codex',text:'after reopen'})
  await room.close()
  room=await openRoom({directory,providers})
  t.after(()=>room.close())
  let state=await room.snapshot()
  assert.deepEqual([state.task.state,state.queue.length],['interrupted_needs_review',1])
  await assert.rejects(command(room,{type:'next'}),/没有可以开始/)
  await command(room,{type:'abort'}); await room.whenIdle()
  state=await room.snapshot()
  assert.deepEqual([turns.at(-1).text,state.queue.length,state.task.state],['after reopen',0,'completed'])
})
test('a reply line that starts with @seat hands work on, only when allowed, never to itself, and at most three hops',async t=>{
  const directory=await temporary(t)
  const {providers,turns}=scripted({
    claude:['plain','我先说完。\n@Codex 请核对字数\n```\n@neon 代码里的不算\n```','@Claude 自己不算\n@基米氖 再看看'],
    codex:['- @Claude 我核对完了，请你收尾'],
    neon:['@Codex 第四跳'],
  })
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'ask',seat:'claude',text:'no mentions yet'}); await room.whenIdle()
  assert.deepEqual(turns.map(t=>t.seat),['claude'])
  assert.equal(turns[0].mentions,false)
  await command(room,{type:'mentions',enabled:true})
  await command(room,{type:'ask',seat:'claude',text:'go'}); await room.whenIdle()
  const state=await room.snapshot()
  assert.deepEqual(turns.map(t=>t.seat),['claude','claude','codex','claude','neon'])
  assert.deepEqual(turns.slice(1).map(t=>t.mentions),[true,true,true,false])
  assert.equal(turns[2].text,'Claude 在房间里点名你：@Codex 请核对字数')
  assert.equal(turns[3].text,'Codex 在房间里点名你：@Claude 我核对完了，请你收尾')
  const originals=state.events.filter(e=>e.kind==='original').slice(2)
  assert.deepEqual(originals.map(e=>[e.seat,e.hop,e.actor]),[['codex',1,'claude'],['claude',2,'codex'],['neon',3,'claude']])
  assert.match(state.events.findLast(e=>e.kind==='notice').text,/3 跳上限/)
  assert.deepEqual([state.queue.length,state.task.state],[0,'completed'])
  const {mentionsIn}=await import('./room.mjs')
  assert.deepEqual(mentionsIn('> @gemini 看一下\n1. @CODEX 也看\n@Claude 第三个', 'claude').map(m=>m.seat),['neon','codex'])
  assert.deepEqual(mentionsIn('邮件 a@codex.com 不算\n@Codexes 不算', 'neon'),[])
})
test('file access is set per seat, handed to the seat with the room folder, recorded, and starts a new session when changed',async t=>{
  const directory=await temporary(t)
  const {providers,turns}=scripted({})
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await assert.rejects(command(room,{type:'access',seat:'claude',level:'root'}),/有效席位和权限/)
  await command(room,{type:'ask',seat:'claude',text:'plain'}); await room.whenIdle()
  await command(room,{type:'access',seat:'claude',level:'write'})
  let state=await room.snapshot()
  assert.deepEqual([state.access.claude,state.sessions.claude.continues,state.workspaceIsDefault],['write',false,true])
  await command(room,{type:'ask',seat:'claude',text:'edit'}); await room.whenIdle()
  state=await room.snapshot()
  const workspace=join(directory,'workspace')
  assert.deepEqual(turns.map(t=>t.access),[{level:'text'},{level:'write',workspace,folders:[workspace]}])
  assert.deepEqual(state.events.findLast(e=>e.kind==='dispatch').access,{level:'write',workspace,folders:[workspace]})
  assert.deepEqual(state.events.findLast(e=>e.kind==='artifact').activity,['读取 notes.md','修改 plan.md'])
  assert.equal(state.sessions.claude.continues,true)
  await assert.rejects(command(room,{type:'workspace',path:'/etc'}),/用户目录里/)
  await assert.rejects(command(room,{type:'workspace',path:join(directory,'missing')}),/找不到/)
  await command(room,{type:'workspace',path:''})
  assert.equal((await room.snapshot()).revision,state.revision)
})

// ---- roles and routing ----
test('roles set the relay order and each seat\'s part; presets fill both and every part can be edited',async t=>{
  const directory=await temporary(t)
  const {providers,turns}=scripted({})
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  assert.equal((await room.snapshot()).roles.preset,'plan-build-review')
  await assert.rejects(command(room,{type:'roles',preset:'nope',order:['claude','codex'],parts:{}}),/有效的分工/)
  await assert.rejects(command(room,{type:'roles',preset:'custom',order:['claude'],parts:{}}),/有效的分工/)
  await command(room,{type:'roles',preset:'architect-build-review',order:['claude','codex','neon'],parts:{codex:'实现：用 TypeScript 写'}})
  const state=await room.snapshot()
  assert.deepEqual(state.roles.order,['claude','codex','neon'])
  assert.equal(state.roles.parts.codex,'实现：用 TypeScript 写')
  assert.match(state.events.at(-1).text,/Claude（架构） → Codex（实现） → 基米氖（审查）/)
  await command(room,{type:'start',text:'做个小工具'}); await room.whenIdle()
  assert.deepEqual(turns.map(t=>t.seat),['claude','codex','neon'])
  const done=await room.snapshot()
  assert.deepEqual(done.events.find(e=>e.kind==='original' && e.text==='做个小工具').order,['claude','codex','neon'])
  assert.equal(done.task.state,'completed')
  await command(room,{type:'roles',preset:'pair',order:['claude','codex'],parts:{}})
  await command(room,{type:'start',text:'两席'}); await room.whenIdle()
  assert.deepEqual(turns.slice(3).map(t=>t.seat),['claude','codex'])
})
test('a routed message is kept first, then handed to the seat or relay the small model picks; failures leave it as a remark',async t=>{
  const directory=await temporary(t)
  const fixture=createRelayFixture()
  let answer='{"action":"single","seat":"codex","reason":"需要验收"}'
  const prompts=[]
  fixture.providers.claude.route=async input=>{prompts.push(input.text);return {text:answer}}
  const room=await openRoom({directory,mode:'protocol-fixture',providers:fixture.providers})
  t.after(()=>room.close())
  for (const [seat,choice] of Object.entries(fixtureSelections)) await command(room,{type:'select',seat,...choice})
  await command(room,{type:'router',seat:'claude',model:fixtureSelections.claude.model,effort:fixtureSelections.claude.effort})
  const route=async text=>{await command(room,{type:'route',text}); while((await room.snapshot()).routing) await new Promise(r=>setTimeout(r,5)); await room.whenIdle(); return room.snapshot()}
  let state=await route('帮我核对一下这份清单')
  const kinds=state.events.slice(-7).map(e=>e.kind)
  assert.deepEqual(kinds.slice(0,3),['message','routed','original'])
  assert.match(state.events.find(e=>e.kind==='routed').text,/交给 Codex。需要验收/)
  const original=state.events.find(e=>e.kind==='original')
  assert.deepEqual([original.seat,original.scope,original.fromMessage],['codex','single',state.events.find(e=>e.kind==='message').event_id])
  assert.equal(state.task.state,'completed')
  assert.match(prompts[0],/codex（Codex）：验收/)
  assert.doesNotMatch(prompts[0],/最近的房间记录/)
  answer='{"action":"chat","reason":"问大家"}'
  state=await route('做一个完整的方案')
  assert.match(prompts[1],/最近的房间记录（只供判断，不需要回应）：\n\[Yan\]: 帮我核对一下这份清单\n\[Codex\]: /)
  assert.deepEqual([state.events.findLast(e=>e.kind==='original').scope,state.events.findLast(e=>e.kind==='original').members],['chat',['neon','claude','codex']])
  assert.match(state.events.findLast(e=>e.kind==='routed').text,/大家各回一句/)
  answer='{"action":"none","reason":"只是告知"}'
  state=await route('我下午不在')
  assert.equal(state.events.at(-1).kind,'routed')
  answer='不是 JSON'
  state=await route('随便说说')
  assert.match(state.events.at(-1).text,/没有完成（分派结果无法识别），这条消息按普通发言保留/)
  const plain=(await room.snapshot()).events.filter(e=>e.kind==='original').length
  assert.equal(plain,2)
})

test('in the local room the router goes through the seat checks, and an answer from another model is not used',async t=>{
  const directory=await temporary(t)
  const {providers,seen}=liveProviders({claude:()=>seen.at(-1).text.includes('分派员') ? '{"action":"single","seat":"codex","reason":"核对"}' : 'reply from claude'})
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'router',seat:'claude',...selection('claude')})
  const route=async text=>{await command(room,{type:'route',text}); await room.whenIdle(); return room.snapshot()}
  let state=await route('请核对')
  assert.match(state.events.find(e=>e.kind==='routed').text,/交给 Codex/)
  assert.deepEqual(seen.map(s=>s.seat),['claude','codex'])
  const authorize=providers.claude.authorize
  providers.claude.authorize=async input=>{const permit=await authorize(input); return {...permit,async execute(args){return {...await permit.execute(args),model:'another-model'}}}}
  state=await route('再核对一次')
  assert.match(state.events.at(-1).text,/没有完成（应答型号 another-model 与所选 test-claude 不符）/)
  assert.equal(state.events.filter(e=>e.kind==='original').length,1)
})

test('room memory: seats add notes with a 记住 line, Yan adds and removes them, and every seat is told; MEMORY.md mirrors it',async t=>{
  const directory=await temporary(t)
  let replies=0
  const {providers}=liveProviders({claude:()=>replies++ ? '还记得。' : '好的。\n记住：接口统一用 JSON\n```\n记住：代码块里的不算\n```'})
  const seen=[]
  for (const seat of seats) { const authorize=providers[seat].authorize; providers[seat].authorize=async input=>{const permit=await authorize(input); return {...permit,execute:args=>{seen.push({seat,memory:structuredClone(args.memory)}); return permit.execute(args)}}} }
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'ask',seat:'claude',text:'定个规矩'})
  await room.whenIdle()
  let state=await room.snapshot()
  assert.deepEqual(state.memory.map(m=>[m.note,m.by]),[['接口统一用 JSON','claude']])
  await assert.rejects(command(room,{type:'remember',text:''}),/1 到 300/)
  await command(room,{type:'remember',text:'测试放进测试记录房间'})
  state=await room.snapshot()
  assert.equal(state.events.at(-1).actor,'yan')
  assert.match(readFileSync(join(directory,'MEMORY.md'),'utf8'),/- 接口统一用 JSON（Claude，#\d+）\n- 测试放进测试记录房间（Yan，#\d+）/)
  await command(room,{type:'ask',seat:'codex',text:'看看'})
  await room.whenIdle()
  assert.deepEqual(seen.at(-1).memory,{notes:[{note:'接口统一用 JSON',by:'claude'},{note:'测试放进测试记录房间',by:'yan'}],fresh:true})
  await command(room,{type:'forget',id:state.memory[0].id})
  await assert.rejects(command(room,{type:'forget',id:'evt-999'}),/找不到/)
  await command(room,{type:'ask',seat:'claude',text:'还记得吗'})
  await room.whenIdle()
  assert.deepEqual(seen.at(-1).memory,{notes:[{note:'测试放进测试记录房间',by:'yan'}],fresh:true})
  assert.deepEqual((await room.snapshot()).memory.map(m=>m.note),['测试放进测试记录房间'])
})

test('export writes the conversation as Markdown beside the ledger, all of it or only what came after the last export',async t=>{
  const directory=await temporary(t)
  const {providers}=liveProviders({claude:'## 结论\n可以'})
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  room.setTitle('测试房间')
  await choose(room)
  await command(room,{type:'note',text:'先说背景'})
  await command(room,{type:'ask',seat:'claude',text:'能做吗'})
  await room.whenIdle()
  let state=await command(room,{type:'export',since:'all'})
  const first=state.events.at(-1)
  assert.equal(first.kind,'exported')
  const text=readFileSync(first.path,'utf8')
  assert.ok(first.path.startsWith(join(directory,'exports')))
  assert.match(text,/^# 测试房间 纪要/)
  assert.match(text,/\*\*Yan\*\*（[^）]+）\n\n先说背景/)
  assert.match(text,/\*\*Yan → @Claude\*\*（[^）]+）\n\n能做吗/)
  assert.match(text,/\*\*Claude（test-claude · test-high）\*\*（[^）]+）\n\n## 结论\n可以/)
  assert.doesNotMatch(text,/已登记本次派发意图|回执/)
  await assert.rejects(command(room,{type:'export',since:'new'}),/没有新的记录/)
  await command(room,{type:'note',text:'补一句'})
  state=await command(room,{type:'export',since:'new'})
  const second=readFileSync(state.events.at(-1).path,'utf8')
  assert.match(second,/补一句/)
  assert.doesNotMatch(second,/先说背景/)
})

test('a turn with write access is snapshotted; its changes can be undone, and later edits are not overwritten without asking',async t=>{
  const directory=await temporary(t)
  const {providers}=liveProviders()
  const folder=join(directory,'workspace')
  let edit=()=>{}
  const authorize=providers.claude.authorize
  providers.claude.authorize=async input=>{const permit=await authorize(input); return {...permit,execute:async args=>{edit(); return permit.execute(args)}}}
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'access',seat:'claude',level:'write'})
  const { writeFileSync, existsSync } = await import('node:fs')
  edit=()=>writeFileSync(join(folder,'out.txt'),'v1\n')
  await command(room,{type:'ask',seat:'claude',text:'写个文件'})
  await room.whenIdle()
  let state=await room.snapshot()
  const first=state.events.findLast(e=>e.kind==='artifact')
  assert.deepEqual(first.files.changed,[{status:'A',path:'out.txt',folder}])
  edit=()=>writeFileSync(join(folder,'out.txt'),'v2\n')
  await command(room,{type:'ask',seat:'claude',text:'改一下'})
  await room.whenIdle()
  state=await room.snapshot()
  const second=state.events.findLast(e=>e.kind==='artifact')
  assert.deepEqual(second.files.changed,[{status:'M',path:'out.txt',folder}])
  writeFileSync(join(folder,'out.txt'),'by hand\n')
  await assert.rejects(command(room,{type:'undo',ref:second.event_id,force:false}),/又改过：out\.txt/)
  await command(room,{type:'undo',ref:second.event_id,force:true})
  assert.equal(readFileSync(join(folder,'out.txt'),'utf8'),'v1\n')
  await assert.rejects(command(room,{type:'undo',ref:second.event_id,force:true}),/已经撤销过/)
  state=await command(room,{type:'undo',ref:first.event_id,force:false})
  assert.equal(existsSync(join(folder,'out.txt')),false)
  assert.deepEqual(state.undone,[second.event_id,first.event_id])
  assert.match(state.events.at(-1).text,/已撤销 #\d+ 的改动（1 个文件）/)
  await assert.rejects(command(room,{type:'undo',ref:'evt-1',force:false}),/没有可撤销的改动/)
})

test('at the ask level a seat waits for Yan: the request and the answer are recorded',async t=>{
  const directory=await temporary(t)
  const {providers}=liveProviders()
  const answers=[]
  const authorize=providers.claude.authorize
  providers.claude.authorize=async input=>{const permit=await authorize(input); return {...permit,execute:async args=>{
    answers.push(await args.approve({kind:'command',summary:'运行 ls'}))
    answers.push(await args.approve({kind:'edit',summary:'写入 a.txt'}))
    return permit.execute(args)}}}
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'access',seat:'neon',level:'ask'})
  assert.equal((await room.snapshot()).access.neon,'ask')
  await command(room,{type:'access',seat:'claude',level:'ask'})
  await command(room,{type:'ask',seat:'claude',text:'整理一下'})
  const waitFor=async count=>{for(let i=0;i<200;i++){const s=await room.snapshot(); if(s.approvals.length===count) return s; await new Promise(r=>setTimeout(r,5))} throw new Error('no approval')}
  let state=await waitFor(1)
  assert.deepEqual(state.approvals.map(a=>[a.seat,a.kind,a.summary]),[['claude','command','运行 ls']])
  assert.equal(state.events.at(-1).kind,'approval')
  assert.equal(state.events.at(-1).actor,'claude')
  await command(room,{type:'approve',id:state.approvals[0].id,allow:true})
  await assert.rejects(command(room,{type:'approve',id:state.approvals[0].id,allow:true}),/已经处理过/)
  state=await waitFor(1)
  await command(room,{type:'approve',id:state.approvals[0].id,allow:false})
  await room.whenIdle()
  state=await room.snapshot()
  assert.deepEqual(answers,[true,false])
  assert.deepEqual(state.events.filter(e=>e.kind==='approval_result').map(e=>[e.text,e.actor]),[['已允许 Claude：运行 ls','yan'],['已拒绝 Claude：写入 a.txt','yan']])
  assert.equal(state.task.state,'completed')
  assert.deepEqual(state.approvals,[])
})

test('steering reaches a seat that can take it mid-reply; for one that cannot, it is queued right after the turn',async t=>{
  const directory=await temporary(t)
  const {providers,seen}=liveProviders()
  let release, steered=null
  const authorize=providers.claude.authorize
  providers.claude.authorize=async input=>{const permit=await authorize(input); return {...permit,execute:async args=>{
    args.onSteerReady(async text=>{steered=text; release(); return true})
    await new Promise(r=>{release=r})
    return permit.execute(args)}}}
  const neonAuthorize=providers.neon.authorize
  let neonRelease
  providers.neon.authorize=async input=>{const permit=await neonAuthorize(input); return {...permit,execute:async args=>{
    if(!neonRelease) await new Promise(r=>{neonRelease=r})
    return permit.execute(args)}}}
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await assert.rejects(command(room,{type:'steer',text:'改短'}),/没有正在回复/)
  await command(room,{type:'ask',seat:'claude',text:'写一段'})
  let state
  for(let i=0;i<200;i++){state=await room.snapshot(); if(state.live?.canSteer) break; await new Promise(r=>setTimeout(r,5))}
  assert.equal(state.live.canSteer,true)
  await command(room,{type:'steer',text:'改短一点'})
  await room.whenIdle()
  state=await room.snapshot()
  assert.equal(steered,'改短一点')
  assert.equal(state.events.find(e=>e.kind==='steered').text,'在 Claude 回复途中补充：改短一点')
  await command(room,{type:'ask',seat:'neon',text:'说说'})
  for(let i=0;i<200;i++){state=await room.snapshot(); if(state.live?.seat==='neon') break; await new Promise(r=>setTimeout(r,5))}
  assert.equal(state.live.canSteer,false)
  await command(room,{type:'steer',text:'再补一句'})
  assert.equal((await room.snapshot()).queue[0].request.text,'（补充上一条）再补一句')
  neonRelease()
  await room.whenIdle()
  assert.equal(seen.at(-1).seat,'neon')
  assert.match(seen.at(-1).text,/补充上一条/)
})

test('with hand-over on, a seat out of quota passes a single request to the next seat, and a relay step to a free seat',async t=>{
  const directory=await temporary(t)
  const {providers,seen}=liveProviders()
  const full={claude:'claude_quota_full'}
  for (const seat of seats) { const probe=providers[seat].probe; providers[seat].probe=async input=>full[seat] ? {state:'blocked',code:full[seat],reason:names[seat]+' 额度窗口已满，未发送。'} : probe(input) }
  const names={neon:'基米氖',claude:'Claude',codex:'Codex'}
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'ask',seat:'claude',text:'问一下'})
  await room.whenIdle()
  let state=await room.snapshot()
  assert.equal(state.task.state,'blocked')
  assert.equal(seen.length,0)
  await command(room,{type:'fallback',enabled:true})
  await command(room,{type:'ask',seat:'claude',text:'再问一下'})
  await room.whenIdle()
  state=await room.snapshot()
  assert.equal(state.events.find(e=>e.kind==='handover').text,'Claude 的额度用完了，这条转交给 基米氖。')
  assert.deepEqual([seen.at(-1).seat,seen.at(-1).text],['neon','再问一下'])
  assert.equal(state.task.state,'completed')
  assert.deepEqual(state.events.findLast(e=>e.kind==='original').tried,['claude'])
  // Relay: the two-seat preset leaves Neon free to take Claude's step, with Claude's part.
  await command(room,{type:'roles',preset:'pair',order:['claude','codex'],parts:{}})
  await command(room,{type:'start',text:'做个方案'})
  await room.whenIdle()
  state=await room.snapshot()
  assert.match(state.events.find(e=>e.kind==='substituted').text,/这一棒由 基米氖 接替（执行）/)
  assert.deepEqual(seen.slice(-2).map(s=>s.seat),['neon','codex'])
  assert.equal(state.task.state,'completed')
  // Nobody free: the relay stops and says why.
  full.neon='neon_quota_empty'
  await command(room,{type:'start',text:'再做一个'})
  await room.whenIdle()
  state=await room.snapshot()
  assert.equal(state.task.state,'blocked')
  assert.match(state.events.at(-1).text,/没有空着的席位/)
})

test('a review round: blind answers, anonymous reviews of them, then the chair combines; seats never see names',async t=>{
  const directory=await temporary(t)
  const {providers}=liveProviders()
  const inputs=[]
  for (const seat of seats) { const authorize=providers[seat].authorize; providers[seat].authorize=async input=>{const permit=await authorize(input); return {...permit,execute:args=>{inputs.push({seat,scope:args.scope,review:args.review,handoffs:args.handoffs.map(h=>[h.label,h.part,h.text])}); return permit.execute(args)}}} }
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await assert.rejects(command(room,{type:'review',text:'哪个方案好'}),/至少要两席/)
  await choose(room)
  await command(room,{type:'chair',seat:'claude'})
  await command(room,{type:'review',text:'哪个方案好'})
  await room.whenIdle()
  const state=await room.snapshot()
  assert.deepEqual(inputs.map(i=>[i.seat,i.review.stage]),[['neon','answer'],['claude','answer'],['codex','answer'],['neon','judge'],['claude','judge'],['codex','judge'],['claude','chair']])
  assert.ok(inputs.slice(0,3).every(i=>i.handoffs.length===0))
  assert.deepEqual(inputs[3].handoffs,[['方案 A','answer','reply from neon'],['方案 B','answer','reply from claude'],['方案 C','answer','reply from codex']])
  assert.deepEqual(inputs[6].handoffs.map(h=>h[0]),['方案 A','方案 B','方案 C','评审 1','评审 2','评审 3'])
  const originals=state.events.filter(e=>e.kind==='original')
  assert.deepEqual(originals.map(e=>[e.scope,e.stage]),[['review','answer'],['review','judge'],['review','chair']])
  assert.deepEqual(originals[1].labels,{A:'neon',B:'claude',C:'codex'})
  assert.equal(state.task.state,'completed')
  assert.equal(state.events.filter(e=>e.kind==='complete').at(-1).text,'评审：主席汇总完成。')
})

test('words Neon could not take mid-reply are queued as its next message',async t=>{
  const directory=await temporary(t)
  const {providers,seen}=liveProviders()
  const authorize=providers.neon.authorize
  let calls=0
  providers.neon.authorize=async input=>{const permit=await authorize(input); return {...permit,execute:async args=>{
    const result=await permit.execute(args); return calls++ ? result : {...result,steerMissed:['改短一点']}}}}
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'ask',seat:'neon',text:'写一段'})
  await room.whenIdle()
  const state=await room.snapshot()
  assert.equal(state.events.find(e=>e.kind==='queued').text,'补充给 基米氖：这一轮没来得及接收，排在下一条')
  assert.deepEqual(seen.map(s=>[s.seat,s.text]),[['neon','写一段'],['neon','（补充上一条）改短一点']])
})

test('say: a message answers the way the scene says; @name goes to that seat alone; switching scenes changes models openly',async t=>{
  const directory=await temporary(t)
  const {providers,seen}=liveProviders()
  const room=await openRoom({directory,providers,profile:{names:()=>({codex:'白龙'})}})
  t.after(()=>room.close())
  await choose(room)
  // Default scene: everyone answers at once.
  await command(room,{type:'say',text:'你们好'})
  await room.whenIdle()
  let state=await room.snapshot()
  const chat=state.events.findLast(e=>e.kind==='original')
  assert.deepEqual([chat.scope,chat.members],['chat',['neon','claude','codex']])
  assert.deepEqual(seen.map(s=>s.scope).sort(),['chat','chat','chat'])
  assert.equal(state.events.at(-1).text,'群聊回复已收齐。')
  assert.equal(state.task.state,'completed')
  // @ with a display name: that seat only.
  await command(room,{type:'say',text:'@白龙 帮我看一下'})
  await room.whenIdle()
  state=await room.snapshot()
  assert.deepEqual([state.events.findLast(e=>e.kind==='original').scope,seen.at(-1).seat],['single','codex'])
  // A relay scene with its own models.
  await room.dispatch({type:'scene',revision:(await room.snapshot()).revision,scene:{id:'mine',key:'4',name:'我的接力',mode:'relay',members:['claude','codex'],order:['claude','codex'],
    parts:{neon:'旁观：x',claude:'执行：写',codex:'验收：查'},personas:{codex:'说话简洁。'},models:{codex:{model:'test-codex-2',effort:'low'}}}})
  state=await room.snapshot()
  assert.equal(state.events.at(-2).text,'切换到情景 4：我的接力（接力）')
  assert.deepEqual(state.selections.codex,{model:'test-codex-2',effort:'low'})
  assert.deepEqual(state.roles.order,['claude','codex'])
  await command(room,{type:'say',text:'写个通知'})
  await room.whenIdle()
  state=await room.snapshot()
  assert.deepEqual(state.events.findLast(e=>e.kind==='original').order,['claude','codex'])
  assert.deepEqual(seen.slice(-2).map(s=>s.seat),['claude','codex'])
  assert.equal(state.events.filter(e=>e.kind==='dispatch').at(-1).persona.length,16)
})

test('a simultaneous chat really runs together; one seat failing voids only its own answer; PASS stays out',async t=>{
  const directory=await temporary(t)
  let release
  const gate=new Promise(r=>{release=r})
  const started=[]
  const {providers}=liveProviders({claude:'PASS'})
  for (const seat of seats) { const authorize=providers[seat].authorize; providers[seat].authorize=async input=>{const permit=await authorize(input); return {...permit,execute:async args=>{
    started.push(seat)
    if (started.length===3) release()
    await gate
    if (seat==='codex') return {taskId:args.taskId,opId:args.opId,nativeSessionId:'s-codex',stopped:'官方 CLI 报告本轮出错'}
    return permit.execute(args)}}} }
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'say',text:'大家怎么看'})
  await room.whenIdle()
  const state=await room.snapshot()
  assert.deepEqual(started.sort(),['claude','codex','neon'])
  const task=state.events.filter(e=>e.taskId===state.task.id)
  assert.deepEqual(task.filter(e=>e.kind==='dispatch').map(e=>e.seat).sort(),['claude','codex','neon'])
  assert.equal(task.find(e=>e.kind==='artifact'&&e.seat==='claude').passed,true)
  assert.equal(task.find(e=>e.kind==='interrupted').seat,'codex')
  assert.deepEqual([state.task.state,state.task.ops.neon.state,state.task.ops.codex.state],['completed','done','failed'])
})

test('a relay that is not a task ends after the first seat; later seats may pass',async t=>{
  const directory=await temporary(t)
  const {providers,seen}=liveProviders({neon:'你好呀！\n（无需接力）'})
  const room=await openRoom({directory,providers})
  t.after(()=>room.close())
  await choose(room)
  await command(room,{type:'start',text:'你们好'})
  await room.whenIdle()
  let state=await room.snapshot()
  assert.deepEqual(seen.map(s=>s.seat),['neon'])
  assert.equal(state.events.findLast(e=>e.kind==='artifact').text,'你好呀！')
  assert.equal(state.events.at(-1).text,'这不是需要分工的任务，接力到此结束。')
  assert.equal(state.task.state,'completed')
})

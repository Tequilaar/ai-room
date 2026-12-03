import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {fileURLToPath} from 'node:url'
import {openLocalRoom,makeHandler,serveBrowserRoom} from './host.mjs'
import http from 'node:http'
import {openRoom} from './room.mjs'
import {createRelayFixture,fixtureSelections} from './wire-test/relay-fixture.mjs'

// These tests open the production room. Keep every real provider send switched off, here and in child processes.
process.env.AIROOM_OFFLINE='1'
const origin='http://127.0.0.1:49123'
const token='only-in-this-test'
const request={method:'GET',path:'/api/room',host:new URL(origin).host,authorization:'Bearer '+token}
const post=(cmd,changes={})=>({...request,method:'POST',callerOrigin:origin,contentType:'application/json',body:JSON.stringify(cmd),...changes})
let prefix=()=>mkdtemp(path.join(os.tmpdir(),'airoom-host-'))
test('served static entry and API share a strict, same-origin boundary',async()=>{
  const directory=await prefix()
  const room=await openLocalRoom(directory)
  try {
    const handle=makeHandler(room,origin,token)
    for(const asset of ['/','/room.js','/room.css']){
      const r=await handle({...request,path:asset,authorization:undefined})
      assert.equal(r.status,200);assert.ok(r.body.length>10)
    }
    const start=post({type:'start',text:'audit',revision:0})
    for(const update of [{authorization:'Bearer bad'},{callerOrigin:'https://another.invalid'},{host:'domain.invalid'},{callerOrigin:undefined},{contentType:'text/plain'}]){
      assert.ok((await handle({...start,...update})).status>=400)
    }
    assert.equal((await handle({...request,path:'/../state'})).status,404)
    assert.equal((await handle(post({type:'start',revision:0,text:'audit',mode:'protocol-fixture'}))).status,400)
    assert.equal((await handle(post({type:'authorize',revision:0}))).status,400)
    assert.equal((await handle(post({type:'credits',revision:0,seat:'codex',allow:'yes'}))).status,400)
    assert.equal((await handle(post({type:'credits',revision:0,seat:'gpt',allow:true}))).status,400)
    assert.equal((await handle(post({type:'reset',revision:0,seat:'gpt'}))).status,400)
    assert.equal((await handle(post({type:'reset',revision:0,seat:'codex',extra:1}))).status,400)
    assert.equal((await handle(post({type:'auto',revision:0,seat:'codex',enabled:1}))).status,400)
    assert.equal((await handle(post({type:'catalog',revision:0,seat:'codex'}))).status,400)
    const listed=JSON.parse((await handle(post({type:'catalog',revision:0,seat:'codex',refresh:false}))).body)
    assert.match(listed.catalogs.codex.error,/不读取型号目录/)
    assert.equal(listed.revision,0)
    assert.equal((await handle({...request,path:'/markdown.js',authorization:undefined})).status,200)
    for (const bad of [{type:'access',revision:0,seat:'codex',level:'root'},{type:'workspace',revision:0,path:'x\ny'},{type:'mentions',revision:0,enabled:'yes'},
      {type:'unqueue',revision:0,id:''},{type:'newroom',revision:0,name:' '},{type:'openroom',revision:0,id:5},{type:'next',revision:0,extra:1}]) {
      assert.equal((await handle(post(bad))).status,400,JSON.stringify(bad))
    }
    assert.equal((await handle(post({type:'newroom',revision:0,name:'另一个'}))).status,409)
    assert.equal((await handle(post({type:'start',revision:0,text:'x'.repeat(67000)}))).status,413)
    const snapshot=JSON.parse((await handle(request)).body)
    assert.deepEqual(Object.keys(snapshot.providers).sort(),['claude','codex','neon'])
    assert.equal(snapshot.mode,'local');assert.equal(snapshot.revision,0)
    assert.ok(Object.values(snapshot.providers).every(p=>p.state==='blocked'))
  } finally {await room.close();await rm(directory,{force:true,recursive:true})}
})
test('browser API relays full task in explicitly isolated protocol mode',async()=>{
  const directory=await prefix()
  const {providers}=createRelayFixture()
  const room=await openRoom({directory,mode:'protocol-fixture',providers})
  try {
    const handle=makeHandler(room,origin,token)
    let revision=0
    for(const [seat,c] of Object.entries(fixtureSelections)){
      const r=await handle(post({type:'select',revision,seat,...c}))
      assert.equal(r.status,200);revision=JSON.parse(r.body).revision
    }
    const text='  合成 UI/API 任务\n完整交接 🪴  '
    const submit=post({type:'start',text,revision})
    assert.equal((await handle(submit)).status,200)
    assert.equal((await handle(submit)).status,409)
    await room.whenIdle()
    const result=JSON.parse((await handle(request)).body)
    assert.equal(result.task.state,'completed')
    assert.equal(result.events.find(e=>e.kind==='original').text,text)
    assert.equal(result.events.filter(e=>e.kind==='receipt').length,3)
  } finally {await room.close();await rm(directory,{force:true,recursive:true})}
})
async function runTerminal(directory,commands) {
  const script=fileURLToPath(new URL('./terminal.mjs',import.meta.url))
  const child=spawn(process.execPath,[script,'--jsonl','--directory',directory],{stdio:['pipe','pipe','pipe']})
  let stdout='',stderr=''
  child.stdout.on('data',chunk=>{stdout+=chunk})
  child.stderr.on('data',chunk=>{stderr+=chunk})
  const done=once(child,'close')
  child.stdin.end(commands.map(cmd=>JSON.stringify(cmd)).join('\n')+'\n')
  const [code]=await done
  assert.equal(code,0,stderr)
  return stdout.trim().split('\n').map(s=>JSON.parse(s))
}
test('real terminal entry uses production room, stops before a provider send, survives reopening',async()=>{
  const d=await prefix()
  try {
    const original=' 本机入口 / 空格\n合成核对 '
    const [,selected,stopped]=await runTerminal(d,[{type:'snapshot'},
      {type:'select',seat:'neon',model:'gemini-4-neon',effort:'high',revision:0},
      {type:'start',text:original,revision:1}])
    assert.equal(selected.selections.neon.model,'gemini-4-neon')
    assert.equal(stopped.task.state,'blocked')
    assert.equal(stopped.events.find(e=>e.kind==='original').text,original)
    assert.equal(stopped.events.filter(e=>e.kind==='dispatch').length,0)
    const [after]=await runTerminal(d,[{type:'snapshot'}])
    assert.deepEqual(after.events,stopped.events)
  } finally {await rm(d,{recursive:true,force:true})}
})

test('all three seats can be addressed independently through the production terminal while a room note stays silent',async()=>{
  const directory=await prefix()
  try {
    let revision=0
    const text='@Claude 讨论用的普通群聊原文'
    const [noted]=await runTerminal(directory,[{type:'note',revision,text}])
    assert.equal(noted.events.at(-1).kind,'message')
    assert.equal(noted.task,null)
    revision=noted.revision
    for (const [seat, selection] of Object.entries(fixtureSelections)) {
      const [selected, stopped]=await runTerminal(directory,[
        {type:'select',revision,seat,...selection},
        {type:'ask',revision:revision+1,seat,text:'合成接入检查'},
      ])
      assert.deepEqual(selected.selections[seat],selection)
      assert.equal(stopped.task.seat,seat)
      assert.equal(stopped.task.state,'blocked')
      assert.equal(stopped.events.filter(event=>event.kind==='dispatch').length,0)
      const [ended]=await runTerminal(directory,[{type:'abort',revision:stopped.revision}])
      revision=ended.revision
    }
    const [final]=await runTerminal(directory,[{type:'snapshot'}])
    assert.equal(final.events[0].text,text)
    assert.equal(final.events.filter(event=>event.kind==='original').length,3)
    assert.equal(final.events.filter(event=>event.kind==='receipt').length,0)
  } finally {await rm(directory,{force:true,recursive:true})}
})

test('ordinary Chinese terminal commands write a note and direct a task to Claude without dispatch',async()=>{
  const directory=await prefix()
  try {
    const script=fileURLToPath(new URL('./terminal.mjs',import.meta.url))
    const child=spawn(process.execPath,[script,'--directory',directory],{stdio:['pipe','pipe','pipe']})
    let stdout='',stderr=''
    child.stdout.on('data',chunk=>{stdout+=chunk})
    child.stderr.on('data',chunk=>{stderr+=chunk})
    const done=once(child,'close')
    child.stdin.end(['发言 @Claude 仅记原文','选择 claude claude-sonnet-5-5 high','@Claude 合成单席任务','状态','退出'].join('\n')+'\n')
    const [exit]=await done
    assert.equal(exit,0,stderr)
    assert.match(stdout,/AI Room · 第一个房间 · 记录版本/)
    const [after]=await runTerminal(directory,[{type:'snapshot'}])
    assert.equal(after.events[0].text,'@Claude 仅记原文')
    assert.equal(after.task.seat,'claude')
    assert.equal(after.events.find(e=>e.kind==='original').text,'合成单席任务')
    assert.equal(after.events.filter(e=>e.kind==='dispatch').length,0)
  } finally {await rm(directory,{force:true,recursive:true})}
})

test('a page that already has the record gets only the newer entries; another room or a bad mark gets everything', async () => {
  const directory = await prefix()
  const room = await openLocalRoom(directory)
  try {
    const handle = makeHandler(room, origin, token)
    for (const [i, text] of ['一', '二', '三'].entries()) {
      assert.equal((await handle(post({ type: 'remember', revision: i, text: '记住' + text }))).status, 200)
    }
    const full = JSON.parse((await handle(request)).body)
    assert.deepEqual([full.revision, full.events.length, full.eventsFrom], [3, 3, undefined])
    await handle(post({ type: 'remember', revision: 3, text: '记住四' }))
    const newer = JSON.parse((await handle({ ...request, path: '/api/room?since=3&roomId=only' })).body)
    assert.deepEqual([newer.revision, newer.eventsFrom, newer.events.map(e => e.seq)], [4, 3, [4]])
    // The rest of the room is whole: what the page shows besides the record is all there.
    assert.equal(newer.memory.length, 4)
    // Nothing new: an empty list, still marked.
    const same = JSON.parse((await handle({ ...request, path: '/api/room?since=4&roomId=only' })).body)
    assert.deepEqual([same.eventsFrom, same.events.length], [4, 0])
    for (const query of ['?since=2&roomId=another', '?since=9&roomId=only', '?since=x&roomId=only', '?since=-1&roomId=only', '?since=0&roomId=only']) {
      const answer = JSON.parse((await handle({ ...request, path: '/api/room' + query })).body)
      assert.deepEqual([answer.eventsFrom, answer.events.length], [undefined, 4], query)
    }
  } finally { await room.close() }
})

test('larger answers go compressed to a client that takes it, plain to one that does not', async () => {
  const directory = await prefix()
  const room = await openLocalRoom(directory)
  const server = await serveBrowserRoom(room)
  try {
    const entry = new URL(server.entry)
    const secret = new URLSearchParams(entry.hash.slice(1)).get('room')
    const get = encoding => new Promise((resolve, reject) => http.get({ host: entry.hostname, port: entry.port, path: '/api/room',
      headers: { Authorization: 'Bearer ' + secret, ...(encoding ? { 'Accept-Encoding': encoding } : {}) } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }))
    }).on('error', reject))
    const packed = await get('gzip, deflate')
    assert.equal(packed.headers['content-encoding'], 'gzip')
    const { gunzipSync } = await import('node:zlib')
    const plain = await get(null)
    assert.equal(plain.headers['content-encoding'], undefined)
    assert.deepEqual(JSON.parse(gunzipSync(packed.body)).revision, JSON.parse(plain.body).revision)
    assert.ok(packed.body.length < plain.body.length)
  } finally { await server.close() }
})

import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {access, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises'
import {homedir, tmpdir} from 'node:os'
import path from 'node:path'
import {chromium} from 'playwright'
import {expect} from 'playwright/test'

// Use only the shipped file entries; storage is read for independent audit of this disposable profile.
const files = Object.fromEntries(Object.entries({
  p0:'../index.html', p0Build:'../dist/index.html',
  oldRelay:'./relay/index.html', oldRelayBuild:'./relay/preview/index.html', relay:'./relay/review.html',
  oldFamily:'./claude-delegation/index.html', oldFamilyBuild:'./claude-delegation/preview/index.html',
  family:'./claude-delegation/review.html',
}).map(([name,relative]) => [name,new URL(relative,import.meta.url)]))
const key = {p0:'ai-room.p0.v1',relay:'ai-room:p1:three-seat-relay:v1',family:'ai-room:p1:claude-delegation:v1'}
const allowed = new Set(Object.values(files).map(url => url.href))
const errors = [], external = [], checks = [], legacyPreloads = [], legacyConsole = []
let opening
const digest = value => createHash('sha256').update(value).digest('hex')
const pass = (check,detail = {}) => { checks.push({check,...detail}); console.log('PASS  '+check) }
const dir = await mkdtemp(path.join(tmpdir(),'airoom-joint-'))
const profile = path.join(dir,'browser')
let executablePath = process.env.AI_ROOM_CHROME_BIN
if (!executablePath && process.platform === 'darwin') {
  const cache = path.join(homedir(),'.cache/puppeteer/chrome-headless-shell')
  for (const version of (await readdir(cache)).sort().reverse()) {
    const bin = path.join(cache,version,'chrome-headless-shell-mac-'+process.arch,'chrome-headless-shell')
    if (await access(bin).then(()=>true,()=>false)) { executablePath=bin; break }
  }
}
let context,page
async function launch() {
  context = await chromium.launchPersistentContext(profile,{
    executablePath, timeout:10000, headless:true, offline:true, serviceWorkers:'block', acceptDownloads:true,
    viewport:{width:1440,height:950}, reducedMotion:'reduce',
    env:{HOME:dir,TMPDIR:dir,PATH:'/usr/bin:/bin:/usr/sbin:/sbin'},
    args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
      ...(executablePath ? ['--single-process','--no-zygote','--disable-gpu'] : [])],
  })
  await context.route('**/*',route=>{
    const url=new URL(route.request().url())
    if (allowed.has(url.href) || ['data:','blob:'].includes(url.protocol)) return route.continue()
    if (opening==='p0' && url.href==='file:///src/main.tsx') {
      legacyPreloads.push(url.href)
      return route.abort()
    }
    external.push(url.href); return route.abort()
  })
  await context.routeWebSocket('**/*',socket=>{external.push('websocket');socket.close()})
  page=context.pages()[0]
  page.setDefaultTimeout(5000)
  page.on('pageerror',err=>errors.push(err.message))
  page.on('console',message=>{
    if (message.type()!=='error') return
    const issue={text:message.text(),source:message.location().url}
    if (opening==='p0' && issue.source==='file:///src/main.tsx' && issue.text==='Failed to load resource: net::ERR_FAILED') legacyConsole.push(issue)
    else errors.push(issue)
  })
}
async function open(name) {
  opening=name
  await page.goto(files[name].href)
  const target={p0:'p0Build',oldRelay:'oldRelayBuild',oldFamily:'oldFamilyBuild'}[name] ?? name
  await page.waitForURL(files[target].href)
}
const select=(label,scope=page)=>scope.getByRole('combobox',{name:label,exact:true})
const field=(label,scope=page)=>scope.getByRole('textbox',{name:label,exact:true})
const btn=(label,scope=page)=>scope.getByRole('button',{name:label,exact:true})
const stored=k=>page.evaluate(k=>localStorage.getItem(k),k)
async function download(label) {
  const [file]=await Promise.all([page.waitForEvent('download'),btn(label).click()])
  const stream=await file.createReadStream(), chunks=[]
  for await (const chunk of stream) chunks.push(chunk)
  await file.delete()
  const bytes=Buffer.concat(chunks).toString('utf8')
  return {name:file.suggestedFilename(),bytes,rows:bytes.trimEnd().split('\n').map(line=>JSON.parse(line))}
}
async function plan(text,scope,parentId='',profile='') {
  await select('任务类型').selectOption(scope)
  if (scope==='child') {
    await select('原生样本').selectOption(profile)
    if (!profile) await select('分配来源').selectOption('parent')
    await select('所属母任务').selectOption(parentId)
  }
  await field('任务内容').fill(text)
  await btn('加入任务列表').click()
  return page.locator('article[data-task-id]').last().getAttribute('data-task-id')
}
const card=id=>page.locator('article[data-task-id="'+id+'"]')
async function run(id,scene='ready') {
  if (scene!=='ready') await select('模拟条件',card(id)).selectOption(scene)
  await btn('模拟发送',card(id)).click()
}
async function relayStart(original) {
  await field('模拟任务原文').fill(original)
  await btn('开始三席接力').click()
}

try {
  await launch()
  await open('p0')
  const cp=[]
  const checkpoints=page.locator('[data-checkpoint]')
  for (const message of ['合成 P0 第一条','合成 P0 第二条']) {
    await field('群聊消息').fill(message);await btn('发送消息').click()
    await btn('创建 Checkpoint').click()
    const id=await checkpoints.first().getAttribute('data-checkpoint')
    const file=await download('导出 '+id)
    assert.equal(file.rows[0].id,id);assert.ok(file.rows[0].summary)
    assert.ok(file.rows.slice(1).some(row=>row.text===message))
    cp.push({id,...file})
  }
  assert.notEqual(cp[0].name,cp[1].name)
  assert.deepEqual(cp[1].rows.slice(1,cp[0].rows.length),cp[0].rows.slice(1))
  const originalP0=await stored(key.p0)
  pass('P0 从根目录双击，创建两份独立摘要与逐条原文下载')

  await open('oldFamily')
  await select('母对话模型与档位').selectOption('opus-high');await btn('保存母对话选择').click()
  const legacyId=await plan('旧版母任务合成样本','parent')
  await run(legacyId);await expect(card(legacyId)).toHaveAttribute('data-status','completed')
  const oldFamily=await stored(key.family)
  await open('oldRelay')
  for (const [seat,value] of [['Neon','neon-high'],['Claude','sonnet-medium'],['Codex','astra-high']])
    await select(seat+' 模型与档位').selectOption(value)
  await select('Neon 可用性').selectOption('unsafe')
  await relayStart('旧版安全条件停止样本')
  await expect(page.getByTestId('task-status')).toHaveAttribute('data-status','blocked')
  await btn('中止任务').click()
  const oldRelay=await stored(key.relay)
  assert.ok(JSON.parse(oldRelay).events.some(e=>e.kind==='blocked' && e.text.includes('整轮禁回退')))
  pass('两个验收过的 Finder 入口各自产生历史，包含旧版停发原因')

  await open('relay')
  await expect(page.getByTestId('task-status')).toHaveAttribute('data-status','aborted')
  await select('Neon 可用性').selectOption('ready')
  const text='  合成接力记录\n第二行，保留前后空格。  '
  await relayStart(text)
  await expect(page.getByTestId('task-status')).toHaveAttribute('data-status','completed',{timeout:15000})
  const archive=await download('导出任务归档')
  const events=archive.rows.slice(1)
  assert.equal(events.find(e=>e.kind==='original').text,text)
  assert.equal(new Set(events.map(e=>e.task_id)).size,1)
  const choices=events.filter(e=>e.kind==='dispatch').map(e=>[e.agent,e.choice.id])
  assert.deepEqual(choices,[['neon','neon-high'],['claude','sonnet-medium'],['codex','astra-high']])
  for (const [index,stage] of events.filter(e=>e.kind==='dispatch').entries()) {
    const inputs=events.filter(e=>e.seq<stage.seq && ['original','artifact','handoff'].includes(e.kind))
    assert.deepEqual(stage.refs,inputs.map(e=>e.event_id))
    const result=events.find(e=>e.kind==='artifact' && e.op_id===stage.op_id)
    assert.ok(result.attachments[0].text)
    assert.ok(events.some(e=>e.kind==='receipt' && e.op_id===stage.op_id && e.refs.includes(result.event_id)))
    if (index<2) assert.ok(events.some(e=>e.kind==='handoff' && e.handoff_refs.includes(result.event_id)))
  }
  const relayBytes=await stored(key.relay+':review')
  assert.deepEqual(JSON.parse(relayBytes).events.slice(0,JSON.parse(oldRelay).events.length),JSON.parse(oldRelay).events)
  assert.equal(await stored(key.relay),oldRelay)
  pass('同一任务三席依次收到原文和前序产物与交接，旧账本逐字保留',{choices,taskId:events[0].task_id,archive_sha256:digest(archive.bytes)})

  await open('family')
  await expect(card(legacyId).getByTestId('usage-route')).toHaveText('历史未记录')
  const original='  母任务原文\n保留空格和换行  '
  const parent=await plan(original,'parent')
  const child=await plan('由母对话分配草稿','child',parent)
  await expect(card(child)).toHaveAttribute('data-choice-id','sonnet-medium')
  await expect(card(child)).toHaveAttribute('data-source','parent')
  const failed=[]
  for (const [scene,profile] of [['api_route','codex_subagent'],['foreign_route','agy_session'],['unknown_route','claude_definition'],['unknown_model',''],['unknown_effort',''],['downgrade','']]) {
    const id=await plan('分支探针 '+scene,'child',parent,profile)
    await run(id,scene)
    await expect(card(id)).toHaveAttribute('data-status','blocked')
    await expect(card(id)).toHaveAttribute('data-op-id','')
    failed.push({scene,id})
  }
  await run(child)
  await expect(card(child)).toHaveAttribute('data-status','completed')
  await run(parent)
  await expect(card(parent)).toHaveAttribute('data-model','claude-opus-5-5')
  await expect(card(parent)).toHaveAttribute('data-tier','high')
  const google=await plan('独立跟进样本','child',parent,'agy_session')
  await card(google).getByText('原生协议对照',{exact:true}).click()
  const note='  子会话记录\n第二行  '
  await field('子会话跟进',card(google)).fill(note);await btn('记录跟进',card(google)).click()
  const unknown=await plan('合成提交后断线','child',parent,'codex_subagent')
  await run(unknown,'disconnect')
  await expect(card(unknown)).toHaveAttribute('data-status','interrupted_needs_review')
  const familyBytes=await stored(key.family+':review')
  const log=JSON.parse(familyBytes).events
  assert.deepEqual(log.slice(0,JSON.parse(oldFamily).events.length),JSON.parse(oldFamily).events)
  assert.equal(log.find(e=>e.kind==='plan' && e.taskId===parent).text,original)
  assert.equal(log.find(e=>e.kind==='native_note').text,note)
  for(const {id} of failed) assert.equal(log.filter(e=>e.kind==='dispatch' && e.taskId===id).length,0)
  const newSends=log.filter(e=>e.kind==='dispatch' && e.seq>JSON.parse(oldFamily).events.length)
  assert.deepEqual(newSends.map(e=>e.taskId),[child,parent,unknown])
  for(const e of newSends) {
    assert.equal(e.evidence.route.operationId,e.opId);assert.equal(e.evidence.route.channel,'personal_subscription')
  }
  await btn('模拟重复回执',card(child)).click();assert.equal(await stored(key.family+':review'),familyBytes)
  await expect(page.getByTestId('parent-choice')).toHaveAttribute('data-choice-id','opus-high')
  assert.equal(await stored(key.family),oldFamily)
  pass('母子独立选择、三家分支停发、重复回执、任务原文与子会话跟进逐字入账',{parent,child,failed,unknown})

  await context.close(); context=null
  await launch()
  await open('p0')
  await expect(page.locator('[data-checkpoint]')).toHaveCount(2)
  for(const file of cp) assert.equal((await download('导出 '+file.id)).bytes,file.bytes)
  assert.equal(await stored(key.p0),originalP0)
  await open('p0Build')
  assert.equal((await download('导出 '+cp[0].id)).bytes,cp[0].bytes)
  await open('relay');assert.equal((await download('导出任务归档')).bytes,archive.bytes)
  assert.equal(await stored(key.relay+':review'),relayBytes)
  await open('family')
  await expect(card(parent).getByRole('heading',{level:3})).toHaveCount(1)
  assert.equal(await card(parent).getByRole('heading',{level:3}).textContent(),original)
  await expect(card(unknown)).toHaveAttribute('data-status','interrupted_needs_review')
  await expect(btn('模拟发送',card(unknown))).toHaveCount(0)
  await expect(page.getByTestId('parent-choice')).toHaveAttribute('data-choice-id','opus-high')
  assert.equal(await stored(key.family+':review'),familyBytes)
  await open('oldRelay');await expect(page.getByTestId('task-status')).toHaveAttribute('data-status','aborted')
  assert.equal(await stored(key.relay),oldRelay)
  await open('oldFamily');await expect(page.locator('article[data-task-id]')).toHaveCount(1)
  assert.equal(await stored(key.family),oldFamily)
  pass('同一配置关闭并重启浏览器；旧入口账本、两份 Checkpoint、三席归档和未知操作均逐字一致',{
    checkpoint_sha256:cp.map(f=>digest(f.bytes)),prior_relay_sha256:digest(oldRelay),prior_family_sha256:digest(oldFamily),
    current_relay_sha256:digest(relayBytes),current_family_sha256:digest(familyBytes)})
  assert.deepEqual(external,[]);assert.deepEqual(errors,[])
  const hashes=Object.fromEntries(await Promise.all(Object.entries(files).map(async ([name,url])=>[name,digest(await readFile(url))])))
  const output=new URL('./review-evidence/',import.meta.url)
  await mkdir(output,{recursive:true})
  await writeFile(new URL('joint-browser.json',output),JSON.stringify({checked_utc:new Date().toISOString(),
    browser:await page.evaluate(()=>navigator.userAgent),hashes,checks,external_requests:0,unexpected_browser_errors:0,legacy_shortcut_local_preloads:legacyPreloads,legacy_shortcut_console:legacyConsole},null,2)+'\n')
} finally {
  await context?.close();await rm(dir,{recursive:true,force:true})
}

// Run from the project with an installed Chrome/Chromium and a normal loopback listener.
// Uses synthetic text and a private temporary profile. Only injected protocol peers receive tasks.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { expect } from 'playwright/test'
import { serveRoom, serveBrowserRoom } from '../host.mjs'
import { openRoom } from '../room.mjs'
import { createRelayFixture, fixtureSelections } from '../wire-test/relay-fixture.mjs'

// This check opens the production room in a real browser. It must never send to a real provider.
process.env.AIROOM_OFFLINE = '1'

const seats = ['neon', 'claude', 'codex']
const original = '  核对合成原文 <stage> 与 “引号”。\n第二行含保留空格。  '
// One room record: its header button and its body. Clicking anywhere on it selects it.
const eventButton = (page, kind) => page.locator('#events li[data-kind="' + kind + '"]')
// The right column shows one tab at a time: 席位, 分工, 房间 or 详情.
const tab = (page, name) => page.locator('#tab-' + name).click()

async function openBrowser(profile) {
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const executablePath = process.env.AI_ROOM_CHROME_BIN ||
    (process.platform === 'darwin' && existsSync(macChrome) ? macChrome : undefined)
  return chromium.launchPersistentContext(profile, {
    executablePath, chromiumSandbox: true, headless: true, timeout: 15000,
    locale: 'zh-CN', reducedMotion: 'reduce', acceptDownloads: false, serviceWorkers: 'block',
    args: ['--disable-background-networking', '--disable-component-update', '--no-first-run']
  })
}

async function visit(page, entry, mode) {
  // A failed navigation exception may contain the one-time launch fragment.
  try { await page.goto(entry, { waitUntil: 'domcontentloaded' }) }
  catch { throw new Error('未能打开本机房间启动入口。') }
  await expect(page.locator('#mode')).toHaveAttribute('data-mode', mode)
  assert(new URL(page.url()).hash === '', '启动片段应从地址栏移除')
}

// With a model catalogue the seat shows lists; without one (the offline production room) it falls back to text fields.
async function choose(page, seat) {
  const { model, effort } = fixtureSelections[seat]
  await tab(page, 'seats')
  await expect(page.locator('#catalog-' + seat)).toBeEnabled()
  if (await page.locator('#model-' + seat).isVisible()) {
    await page.locator('#model-' + seat).selectOption(model)
    await page.locator('#effort-' + seat).selectOption(effort)
  } else {
    await page.locator('#model-text-' + seat).fill(model)
    await page.locator('#effort-text-' + seat).fill(effort)
  }
  await page.locator('#save-' + seat).click()
  await expect(page.locator('#selected-' + seat)).toHaveText('已保存 · ' + model + ' · ' + effort)
}

async function chooseAll(page) {
  for (const seat of seats) await choose(page, seat)
}

async function start(page, state) {
  await page.locator('#task-text').fill(original)
  await page.locator('#start').click()
  await expect(page.locator('#task-status')).toHaveAttribute('data-state', state)
  await eventButton(page,'original').click()
  assert.equal(await page.locator('#inspection-body pre.raw').first().textContent(), original)
}

async function withSurface(server, profile, body) {
  const endpoint = new URL(server.entry)
  let context
  try {
    assert.equal(endpoint.protocol,'http:')
    assert.equal(endpoint.hostname,'127.0.0.1')
    assert(endpoint.hash.startsWith('#room='), '启动链接需带房间片段')
    context = await openBrowser(profile)
    const violations = []
    const calls = []
    await context.route('**/*', async route => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== endpoint.origin || url.searchParams.has('room')) {
        violations.push('unexpected destination')
        await route.abort()
        return
      }
      if (url.pathname === '/api/room') {
        if (req.method() === 'POST') {
          const command = req.postDataJSON()
          const fields = {
            select: ['effort','model','revision','seat','type'],
            start: ['revision','text','type'], note: ['revision','text','type'], ask: ['revision','seat','text','type'],
            continue: ['revision','type'], pause: ['revision','type'], abort: ['revision','type'],
            catalog: ['refresh','revision','seat','type'], auto: ['enabled','revision','seat','type'],
            credits: ['allow','revision','seat','type'], reset: ['revision','seat','type'],
            access: ['level','revision','seat','type'], workspace: ['path','revision','type'], mentions: ['enabled','revision','type'],
            next: ['revision','type'], unqueue: ['id','revision','type'], newroom: ['name','revision','type'], openroom: ['id','revision','type'],
            roles: ['order','parts','preset','revision','type'], router: ['effort','model','revision','seat','type'], route: ['revision','text','type'],
            remember: ['revision','text','type'], forget: ['id','revision','type'], export: ['revision','since','type'],
            undo: ['force','ref','revision','type'], approve: ['allow','id','revision','type'], steer: ['revision','text','type'],
            review: ['revision','text','type'], chair: ['revision','seat','type'], fallback: ['enabled','revision','type']
          }[command.type]
          if (!fields || Object.keys(command).sort().join(',') !== fields.join(',') ||
              !Number.isSafeInteger(command.revision)) violations.push('unexpected command fields')
          calls.push(command.type)
        } else {
          if (req.method() !== 'GET') violations.push('unexpected API method')
          calls.push(req.method())
        }
      }
      await route.continue()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    page.on('pageerror', () => violations.push('uncaught page error'))
    await body(page, calls)
    assert.deepEqual(violations, [], '浏览器请求、命令字段及客户端异常')
  } finally {
    try { await context?.close() } finally { await server.close() }
  }
}

// Model catalogues are read automatically when the page opens; they change nothing in the room.
function uiPosts(calls) {
  return calls.filter(type => type !== 'GET' && type !== 'catalog')
}

async function checkLocal(directory, profile) {
  const server = await serveRoom(directory)
  await withSurface(server,profile,async (page,calls) => {
    await page.goto(new URL(server.entry).origin)
    await expect(page.locator('#notice')).toContainText('启动窗口')
    assert.equal(calls.length, 0, '缺少启动片段不得向房间 API 发请求')
    await visit(page,server.entry,'local')
    for (const seat of seats) {
      await expect(page.locator('#model-text-' + seat)).toHaveValue('')
      await expect(page.locator('#effort-text-' + seat)).toHaveValue('')
      await expect(page.locator('#quota-' + seat)).toContainText('额度')
    }
    const note = '@基米氖 这只是上下文。'
    await page.locator('#task-text').fill(note)
    await page.locator('#note').click()
    await expect(eventButton(page,'message')).toContainText(note)
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','idle')
    await expect(eventButton(page,'dispatch')).toHaveCount(0)
    // Start before any model selection. The engine blocks before it can call a real provider.
    await start(page,'blocked')
    await expect(eventButton(page,'dispatch')).toHaveCount(0)
    await expect(eventButton(page,'receipt')).toHaveCount(0)
    await page.locator('#abort').click()
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','aborted')
    // After termination, selections only inspect local preflight evidence. Never start or continue this task.
    await chooseAll(page)
    for (const seat of seats) await expect(page.locator('#provider-' + seat)).toHaveAttribute('data-state','blocked')
    await page.reload()
    await expect(page.locator('#mode')).toHaveAttribute('data-mode','local')
    await expect(eventButton(page,'dispatch')).toHaveCount(0)
    for (const seat of seats) await expect(page.locator('#model-text-' + seat)).toHaveValue(fixtureSelections[seat].model)
    assert.deepEqual(uiPosts(calls),['note','start','abort','select','select','select'])
  })
}

async function startFixture(directory, options = {}) {
  const fixture = createRelayFixture(options)
  const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers })
  try {
    const server = await serveBrowserRoom(room)
    return { fixture, room, server }
  } catch (error) {
    await room.close()
    throw error
  }
}

async function checkRelay(directory, profile) {
  const {fixture,server} = await startFixture(directory)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await chooseAll(page)
    await start(page,'completed')
    await expect(eventButton(page,'artifact')).toHaveCount(3)
    await expect(eventButton(page,'handoff')).toHaveCount(2)
    await expect(eventButton(page,'receipt')).toHaveCount(3)
    // Replies are shown as Markdown: the synthetic reply starts with a level-two heading.
    await expect(page.locator('#events li[data-kind=artifact] .md-h2')).toHaveText(['需求清单','执行稿','验收报告'])
    await tab(page,'seats')
    for (const seat of seats) await expect(page.locator('#model-' + seat)).toBeVisible()
    for (let i=0; i<seats.length; i++) {
      await eventButton(page,'artifact').nth(i).click()
      const result = await page.locator('#inspection-body pre.raw').first().textContent()
      assert(result.includes(original), '产物应指回保留空格和换行的原文')
      assert.equal(fixture.trace[i].seat,seats[i])
      assert.deepEqual(fixture.trace[i].selection,fixtureSelections[seats[i]])
    }
    await eventButton(page,'handoff').first().click()
    await page.locator('#inspection-body button.ref').filter({hasText:'产物'}).click()
    await expect(page.locator('#events button[aria-pressed=true]')).toHaveAttribute('data-kind','artifact')
    assert.equal(fixture.trace.length,3)
    assert.deepEqual(uiPosts(calls),['select','select','select','start'])
  })
}

async function checkReopen(directory, profile) {
  const first = await startFixture(directory,{disconnectAt:'claude'})
  let before
  await withSurface(first.server,profile,async (page,calls) => {
    await visit(page,first.server.entry,'protocol-fixture')
    await chooseAll(page)
    await start(page,'interrupted_needs_review')
    await expect(eventButton(page,'dispatch')).toHaveCount(2)
    await expect(eventButton(page,'receipt')).toHaveCount(1)
    await expect(page.locator('#continue')).toBeHidden()
    before = await first.room.snapshot()
    assert.deepEqual(first.fixture.trace.map(turn => turn.seat),['neon','claude'])
    assert.deepEqual(uiPosts(calls),['select','select','select','start'])
  })
  // Both the browser and the server were closed. Reuse only the saved room and test profile.
  const second = await startFixture(directory)
  await withSurface(second.server,profile,async (page,calls) => {
    await visit(page,second.server.entry,'protocol-fixture')
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','interrupted_needs_review')
    await expect(page.locator('#continue')).toBeHidden()
    await expect(eventButton(page,'dispatch')).toHaveCount(2)
    await expect(eventButton(page,'receipt')).toHaveCount(1)
    await eventButton(page,'original').click()
    assert.equal(await page.locator('#inspection-body pre.raw').first().textContent(),original)
    await page.locator('#refresh').click()
    await expect(page.locator('#refresh')).toBeEnabled()
    await second.room.whenIdle()
    const after = await second.room.snapshot()
    assert.deepEqual(after.events,before.events)
    assert.deepEqual(after.selections,fixtureSelections)
    assert.deepEqual(after.task,before.task)
    assert.deepEqual(second.fixture.trace,[])
    assert.deepEqual(uiPosts(calls),[])
  })
}

async function checkPause(directory, profile) {
  const {providers} = createRelayFixture()
  let executions = 0
  providers.neon.execute = async ({signal}) => {
    executions++
    await new Promise(resolve => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort',resolve,{once:true})
    })
    throw new Error('合成操作中断，结果未知。')
  }
  const room = await openRoom({directory, mode:'protocol-fixture',providers})
  const server = await serveBrowserRoom(room).catch(async error => {
    await room.close()
    throw error
  })
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await chooseAll(page)
    await start(page,'running')
    await page.locator('#pause').click()
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','interrupted_needs_review')
    await expect(page.locator('#continue')).toBeHidden()
    await expect(eventButton(page,'dispatch')).toHaveCount(1)
    await expect(eventButton(page,'receipt')).toHaveCount(0)
    await room.whenIdle()
    assert.equal(executions,1)
    assert.deepEqual(uiPosts(calls),['select','select','select','start','pause'])
  })
}

async function checkSingleSeat(directory, profile) {
  const {fixture,room,server} = await startFixture(directory)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await expect(page.locator('#recipient')).toHaveValue('relay')
    // Verify that two seats can work independently while Neon has no selection.
    const order = ['claude','codex','neon']
    for (const [i,seat] of order.entries()) {
      await choose(page, seat)
      await page.locator('#recipient').selectOption(seat)
      if (i === 0) {
        await page.locator('#task-text').fill('@Claude 普通发言依旧只写入上下文')
        await page.locator('#note').click()
        await expect(eventButton(page,'message')).toHaveCount(1)
        assert.deepEqual(fixture.trace,[])
      }
      const text = original + '\n' + seat
      await page.locator('#task-text').fill(text)
      await page.locator('#start').click()
      await expect(eventButton(page,'receipt')).toHaveCount(i+1)
      await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
      await expect(eventButton(page,'handoff')).toHaveCount(0)
      await eventButton(page,'original').last().click()
      assert.equal(await page.locator('#inspection-body pre.raw').first().textContent(),text)
      assert.deepEqual(fixture.trace.map(record => record.seat),order.slice(0,i+1))
      const state = await room.snapshot()
      const events = state.events.filter(event => event.taskId === state.task.id)
      assert.deepEqual(events.filter(event => event.kind === 'dispatch').map(event => event.seat),[seat])
      assert.deepEqual(events.filter(event => event.kind === 'receipt').map(event => event.seat),[seat])
    }
    assert.deepEqual(uiPosts(calls),['select','note','ask','select','ask','select','ask'])
  })
}

async function checkRound(directory, profile) {
  const {fixture,room,server} = await startFixture(directory)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await chooseAll(page)
    await tab(page,'seats')
    await page.locator('#auto-claude').check()
    await expect(page.locator('#auto-claude')).toBeChecked()
    await page.locator('#auto-codex').check()
    await expect(page.locator('#note')).toHaveText('发言 · Claude、Codex 可回应')
    await page.locator('#task-text').fill('大家看一下这个想法')
    await page.locator('#note').click()
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    await expect(page.locator('#events li[data-kind=original] .event-head b').last()).toHaveText('群聊发言')
    await expect(eventButton(page,'artifact')).toHaveCount(2)
    assert.deepEqual(fixture.trace.map(record => record.seat),['claude','codex'])
    const state = await room.snapshot()
    assert.deepEqual(state.auto,{neon:false,claude:true,codex:true})
    assert.deepEqual(uiPosts(calls),['select','select','select','auto','auto','note'])
  })
}

// Rooms, room settings and file access in the production entry (sending switched off).
async function checkRooms(directory, profile) {
  const server = await serveRoom(directory)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'local')
    await expect(page.locator('#room-title')).toHaveText('第一个房间')
    await choose(page,'claude')
    await page.locator('#access-claude').selectOption('write')
    await expect(page.locator('#events li[data-kind=access]')).toContainText('读取和修改工作文件夹')
    await tab(page,'room')
    await page.locator('#mentions').check()
    await expect(page.locator('#events li[data-kind=mentions]')).toHaveCount(1)
    await page.locator('#workspace-path').fill('/etc')
    await page.locator('#workspace-save').click()
    await expect(page.locator('#notice')).toContainText('用户目录里')
    await page.locator('#refresh').click()
    await expect(page.locator('#workspace-note')).toHaveText('当前用的是这个房间的默认文件夹')
    await page.locator('#new-room-name').fill('日常')
    await page.locator('#new-room-save').click()
    await expect(page.locator('#room-title')).toHaveText('日常')
    await expect(page.locator('#events li')).toHaveCount(3)
    await expect(page.locator('#access-claude')).toHaveValue('write')
    await expect(page.locator('#mentions')).toBeChecked()
    await expect(page.locator('#selected-claude')).toContainText(fixtureSelections.claude.model)
    await page.locator('#room-list button', { hasText: '第一个房间' }).click()
    await expect(page.locator('#room-title')).toHaveText('第一个房间')
    await expect(page.locator('#events li[data-kind=access]')).toHaveCount(1)
    assert.deepEqual(uiPosts(calls),['select','access','mentions','workspace','newroom','openroom'])
  })
}

// Requests made while a seat is replying wait in line and start on their own afterwards.
async function checkQueue(directory, profile) {
  const fixture = createRelayFixture()
  let release
  const original = fixture.providers.claude.execute
  fixture.providers.claude.execute = async input => {
    if (!release) await new Promise(resolve => { release = resolve })
    return original(input)
  }
  const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers })
  const server = await serveBrowserRoom(room)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await chooseAll(page)
    await page.locator('#recipient').selectOption('claude')
    await page.locator('#task-text').fill('第一条')
    await page.locator('#start').click()
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','running')
    await page.locator('#recipient').selectOption('codex')
    await page.locator('#task-text').fill('第二条')
    await expect(page.locator('#start')).toHaveText('排队：@Codex 单席召请')
    await page.locator('#start').click()
    await expect(page.locator('#queue li')).toHaveCount(1)
    await page.locator('#recipient').selectOption('neon')
    await page.locator('#task-text').fill('第三条')
    await page.locator('#start').click()
    await expect(page.locator('#queue li')).toHaveCount(2)
    await page.locator('#queue li').last().getByRole('button',{name:'取消'}).click()
    await expect(page.locator('#queue li')).toHaveCount(1)
    release()
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    await expect(page.locator('#queue')).toBeHidden()
    await room.whenIdle()
    assert.deepEqual(fixture.trace.map(record => record.seat),['claude','codex'])
    await expect(page.locator('#events li[data-kind=original] .event-head b').last()).toHaveText('开始排队的请求')
    assert.deepEqual(uiPosts(calls),['select','select','select','ask','ask','ask','unqueue'])
  })
}

// Hand-off presets, a custom order, and a message the small model routes to one seat.
async function checkRoles(directory, profile) {
  const fixture = createRelayFixture()
  const asked = []
  fixture.providers.claude.route = async input => { asked.push(input.text); return { text: '{"action":"single","seat":"codex","reason":"需要验收"}' } }
  const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers })
  const server = await serveBrowserRoom(room)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await chooseAll(page)
    await tab(page,'roles')
    await expect(page.locator('#roles-preset')).toHaveValue('plan-build-review')
    await page.locator('#roles-preset').selectOption('pair')
    await expect(page.locator('#order-3')).toHaveValue('')
    await page.locator('#roles-save').click()
    await expect(page.locator('#events li[data-kind=roles]')).toContainText('Claude（执行） → Codex（审查）')
    await expect(page.locator('#recipient option[value=relay]')).toHaveText('接力 · Claude → Codex')
    await page.locator('#part-codex').fill('验收：逐条核对')
    await expect(page.locator('#roles-preset')).toHaveValue('custom')
    await page.locator('#roles-save').click()
    await expect(page.locator('#events li[data-kind=roles]')).toHaveCount(2)
    const { model, effort } = fixtureSelections.claude
    await page.locator('#router-model').fill(model)
    await page.locator('#router-effort').fill(effort)
    await page.locator('#router-save').click()
    await expect(page.locator('#events li[data-kind=router]')).toHaveCount(1)
    await page.locator('#recipient').selectOption('route')
    await expect(page.locator('#start')).toHaveText('自动分派')
    await page.locator('#task-text').fill('帮我核对')
    await page.locator('#task-text').press('Alt+Enter')
    await page.locator('#task-text').pressSequentially('一下这份清单')
    await expect(page.locator('#task-text')).toHaveValue('帮我核对\n一下这份清单')
    await page.locator('#task-text').press('Enter')
    await expect(page.locator('#events li[data-kind=routed]')).toContainText('交给 Codex')
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    await expect(page.locator('#events li[data-kind=original] .event-head b').last()).toHaveText('自动分派')
    await room.whenIdle()
    assert.deepEqual(fixture.trace.map(record => record.seat),['codex'])
    assert.match(asked[0], /codex（Codex）：验收：逐条核对/)
    assert.match(asked[0], /帮我核对\n一下这份清单/)
    // Room memory and export.
    await tab(page,'room')
    await page.locator('#memory-text').fill('接口统一用 JSON')
    await page.locator('#memory-save').click()
    await expect(page.locator('#memory-list li')).toHaveCount(1)
    await expect(page.locator('#memory-list li')).toContainText('接口统一用 JSON')
    await page.locator('#export').click()
    await expect(page.locator('#notice')).toContainText('已导出纪要')
    await page.locator('#memory-list li button').click()
    await expect(page.locator('#memory-list li')).toHaveText('还没有记忆。')
    assert.deepEqual(uiPosts(calls),['select','select','select','roles','roles','router','route','remember','export','forget'])
  })
}

// A turn with write access shows the files it changed and can be undone; a later hand edit asks first.
async function checkUndo(directory, profile) {
  const fixture = createRelayFixture()
  const { writeFileSync, readFileSync, existsSync } = await import('node:fs')
  const original = fixture.providers.claude.execute
  fixture.providers.claude.execute = async input => { writeFileSync(join(input.access.workspace, 'note.txt'), 'v1\n'); return original(input) }
  const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers })
  const server = await serveBrowserRoom(room)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await choose(page,'claude')
    await page.locator('#access-claude').selectOption('write')
    await page.locator('#recipient').selectOption('claude')
    await page.locator('#task-text').fill('写一个文件')
    await page.locator('#start').click()
    await expect(page.locator('#events li[data-kind=artifact] .files')).toContainText('新建 note.txt')
    const file = join(directory, 'workspace', 'note.txt')
    writeFileSync(file, 'by hand\n')
    await page.locator('#events li[data-kind=artifact] button.undo').click()
    await expect(page.locator('#notice')).toContainText('又改过：note.txt')
    await expect(page.locator('#events li[data-kind=artifact] button.undo')).toHaveText('仍然撤销')
    await page.locator('#events li[data-kind=artifact] button.undo').click()
    await expect(page.locator('#events li[data-kind=artifact] .files')).toContainText('已撤销')
    assert.equal(existsSync(file), false)
    assert.deepEqual(uiPosts(calls),['select','access','ask','undo','undo'])
  })
}

// At the ask level a step waits for an approval card; while the seat replies, Yan can add words to it.
async function checkApprove(directory, profile) {
  const fixture = createRelayFixture()
  const original = fixture.providers.claude.execute
  const answers = []
  let steered = null, wake
  fixture.providers.claude.execute = async input => {
    input.onSteerReady(async text => { steered = text; wake?.(); return true })
    answers.push(await input.approve({ kind: 'command', summary: '运行 ls' }))
    if (!steered) await new Promise(resolve => { wake = resolve })
    return original(input)
  }
  const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers })
  const server = await serveBrowserRoom(room)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await choose(page,'claude')
    await expect(page.locator('#access-neon option[value=ask]')).toHaveCount(1)
    await page.locator('#access-claude').selectOption('ask')
    await page.locator('#recipient').selectOption('claude')
    await page.locator('#task-text').fill('看看文件夹')
    await page.locator('#start').click()
    await expect(page.locator('#approvals')).toContainText('Claude 想运行命令：运行 ls')
    await page.locator('#approvals button.allow').click()
    await expect(page.locator('#approvals')).toBeHidden()
    await page.locator('#task-text').fill('顺便列出大小')
    await expect(page.locator('#steer')).toHaveText('中途补充给 Claude')
    await page.locator('#steer').click()
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    await expect(page.locator('#events li[data-kind=approval_result]')).toContainText('已允许 Claude：运行 ls')
    await expect(page.locator('#events li[data-kind=steered]')).toContainText('顺便列出大小')
    assert.deepEqual(answers,[true])
    assert.equal(steered,'顺便列出大小')
    assert.deepEqual(uiPosts(calls),['select','access','ask','approve','steer'])
  })
}

// A review: three blind answers, three anonymous reviews, the chair's summary; plus the hand-over switch.
async function checkReview(directory, profile) {
  const { fixture, room, server } = await startFixture(directory)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await chooseAll(page)
    await tab(page,'roles')
    await page.locator('#review-chair').selectOption('codex')
    await page.locator('#recipient').selectOption('review')
    await expect(page.locator('#start')).toHaveText('开始评审')
    await page.locator('#task-text').fill('哪个方案更好')
    await page.locator('#start').click()
    await expect(page.locator('#events li[data-kind=original] .event-head b').last()).toHaveText('评审 · 主席汇总')
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    await room.whenIdle()
    assert.deepEqual(fixture.trace.map(record => record.seat),['neon','claude','codex','neon','claude','codex','codex'])
    await tab(page,'room')
    await page.locator('#fallback').check()
    await expect(page.locator('#events li[data-kind=fallback]')).toHaveCount(1)
    assert.deepEqual(uiPosts(calls),['select','select','select','chair','review','fallback'])
  })
}

const root = await mkdtemp(join(tmpdir(),'airoom-browser-check-'))
try {
  for (const [label,check] of [['local',checkLocal],['relay',checkRelay],['reopen',checkReopen],['pause',checkPause],['single-seat',checkSingleSeat],['round',checkRound],['rooms',checkRooms],['queue',checkQueue],['roles',checkRoles],['undo',checkUndo],['approve',checkApprove],['review',checkReview]]) {
    const directory = join(root,label)
    await mkdir(directory)
    await check(directory,join(root,'profile-' + label))
    console.log('PASS',label)
  }
} finally {
  await rm(root,{recursive:true,force:true})
}

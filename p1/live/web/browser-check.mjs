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
import { openRoom, rolePresets } from '../room.mjs'
import { openProfile } from '../profile.mjs'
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
  await page.locator('#recipient').selectOption('relay')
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
            say: ['revision','text','type'], name: ['name','revision','seat','type'], scene: ['id','revision','type'], scenesave: ['revision','scene','type'],
            scenedelete: ['id','revision','type'], combosave: ['combo','revision','type'], combodelete: ['id','revision','type'], picturereset: ['revision','seat','type'],
            review: ['revision','text','type'], chair: ['revision','seat','type'], fallback: ['enabled','revision','type'],
            folders: ['list','revision','type'], revert: ['folder','force','path','ref','revision','type'], revise: ['ref','revision','text','type'],
            stopseat: ['revision','seat','type'], approveplan: ['note','ref','revision','type'], dropplan: ['ref','revision','type'],
            context: ['chars','effort','lines','model','revision','seat','summary','type'], summarize: ['revision','type'],
            schedulesave: ['revision','schedule','type'], scheduledelete: ['id','revision','type'], schedulerun: ['id','revision','type'],
            isolation: ['mode','revision','type'], worktree: ['action','revision','task','type'], preview: ['command','revision','type','url'],
            web: ['enabled','revision','seat','type'], desktopmemory: ['enabled','revision','seat','type'], autoresume: ['enabled','revision','type'], queuefront: ['id','revision','type'],
            verifymode: ['mode','revision','type'], verify: ['revision','seat','task','type'], fixfrom: ['revision','task','type'],
            triggersave: ['revision','trigger','type'], triggerdelete: ['id','revision','type'], triggerrun: ['id','revision','type'],
            suggest: ['revision','seat','type'], consensus: ['revision','text','type'], consensusact: ['action','note','ref','revision','seat','type']
          }[command.type]
          // Files attached to what Yan sends and "plan first" ride along on the sending commands.
          const optional = ['attachments','plan']
          if (!fields || Object.keys(command).filter(key => !optional.includes(key) || fields.includes(key)).sort().join(',') !== fields.join(',') ||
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
  const profile = openProfile(directory, rolePresets)
  const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers, profile })
  try {
    const server = await serveBrowserRoom(room, { profile })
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
    await expect(page.locator('#recipient')).toHaveValue('scene')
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

// Scene 2: everyone answers in turn and sees the earlier answers; ⌥⌘2 switches to it.
async function checkRound(directory, profile) {
  const {fixture,room,server} = await startFixture(directory)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await chooseAll(page)
    await page.keyboard.press('Alt+Meta+Digit2')
    await expect(page.locator('#events li[data-kind=scene]')).toContainText('切换到情景 2：群聊 · 依次回')
    await page.locator('#task-text').fill('大家看一下这个想法')
    await page.locator('#task-text').press('Enter')
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    await expect(page.locator('#events li[data-kind=original] .event-head b').last()).toHaveText('群聊 · 依次回')
    await expect(eventButton(page,'artifact')).toHaveCount(3)
    assert.deepEqual(fixture.trace.map(record => record.seat),['neon','claude','codex'])
    const state = await room.snapshot()
    assert.equal(state.scene.mode,'round')
    assert.deepEqual(uiPosts(calls),['select','select','select','scene','say'])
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
    await expect(page.locator('#folder-list')).toContainText('默认文件夹')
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
    assert.deepEqual(uiPosts(calls),['select','access','mentions','folders','newroom','openroom'])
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

// Scenes: the default simultaneous chat, switching with ⌥⌘, a new scene of one's own, renaming a seat, pictures,
// the router, room memory and export.
async function checkRoles(directory, profile) {
  const fixture = createRelayFixture()
  const asked = []
  fixture.providers.claude.route = async input => { asked.push(input.text); return { text: '{"action":"single","seat":"codex","reason":"需要验收"}' } }
  const shared = openProfile(directory, rolePresets)
  const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers, profile: shared })
  const server = await serveBrowserRoom(room, { profile: shared })
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await chooseAll(page)
    // Pictures load; the default scene answers everyone at once on Enter.
    assert.ok(await page.locator('#roster img.avatar').first().evaluate(img => img.complete && img.naturalWidth > 0))
    await expect(page.locator('#start')).toHaveText('发送 · 群聊 · 同时回')
    await page.locator('#task-text').fill('你们好')
    await page.locator('#task-text').press('Enter')
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    await expect(page.locator('#events li[data-kind=original] .event-head b').last()).toHaveText('群聊 · 同时回')
    await expect(eventButton(page,'artifact')).toHaveCount(3)
    // Renaming a seat changes it everywhere; @ with the new name goes to that seat alone.
    await page.locator('#name-codex').fill('白龙')
    await page.locator('#name-save-codex').click()
    await expect(page.locator('#roster')).toContainText('白龙')
    await page.locator('#task-text').fill('@白龙 看一下')
    await page.locator('#task-text').press('Enter')
    await expect(page.locator('#events li[data-kind=original] .event-head b').last()).toHaveText('点名 白龙')
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    await room.whenIdle()
    await page.locator('#refresh').click()
    await expect(page.locator('#refresh')).toBeEnabled()
    // ⌥⌘8 switches to the two-seat relay.
    await page.keyboard.press('Alt+Meta+Digit8')
    await expect(page.locator('#events li[data-kind=scene]').last()).toContainText('两席：执行 → 审查')
    await expect(page.locator('#recipient option[value=relay]')).toHaveText('接力 · Claude → 白龙')
    // A scene of one's own with a letter key and a persona.
    await tab(page,'roles')
    await expect(page.locator('#scene-list li')).toHaveCount(11)
    await page.locator('#scene-new').click()
    await page.locator('#scene-name').fill('我的群聊')
    await page.locator('#scene-key').fill('a')
    await page.locator('#scene-mode').selectOption('chat')
    await page.locator('#scene-member-neon').uncheck()
    await page.locator('#persona-codex').fill('说话简洁。')
    await page.locator('#scene-save').click()
    await expect(page.locator('#scene-list li')).toHaveCount(12)
    await expect(page.locator('#scene-list li').last().locator('kbd')).toHaveText('A')
    await page.keyboard.press('Alt+Meta+KeyA')
    await expect(page.locator('#scene-current')).toHaveText('当前：A · 我的群聊（群聊 · 同时回）')
    assert.deepEqual(shared.sceneByKey('a').personas, { codex: '说话简洁。' })
    // The router: a message nobody was named in, sent once.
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
    await expect(page.locator('#events li[data-kind=routed]')).toContainText('交给 白龙')
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    await room.whenIdle()
    assert.match(asked[0], /帮我核对\n一下这份清单/)
    // Room memory and export.
    await tab(page,'room')
    await page.locator('#memory-text').fill('接口统一用 JSON')
    await page.locator('#memory-save').click()
    await expect(page.locator('#memory-list li')).toContainText('接口统一用 JSON')
    await page.locator('#export').click()
    await expect(page.locator('#notice')).toContainText('已导出纪要')
    assert.deepEqual(uiPosts(calls),['select','select','select','say','name','say','scene','scenesave','scene','router','route','remember','export'])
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
    await expect(page.locator('#events li[data-kind=artifact] .file-row')).toContainText('note.txt')
    await expect(page.locator('#events li[data-kind=artifact] .file-row .verb')).toHaveText('新建')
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

// The desktop-style parts: attachments and @ files, per-file diffs and undo, plan first, rewriting,
// stopping one seat, search and the theme.
async function checkDesk(directory, profile) {
  const fixture = createRelayFixture()
  const { writeFileSync, existsSync, mkdirSync } = await import('node:fs')
  const seen = []
  let hold = null
  for (const seat of seats) {
    const original = fixture.providers[seat].execute
    fixture.providers[seat].execute = async input => {
      seen.push({ seat, text: input.text, plan: input.plan, access: input.access?.level, attachments: (input.attachments ?? []).map(item => item.name), revised: input.revised?.text })
      if (seat === 'claude' && input.access?.level === 'write') writeFileSync(join(input.access.workspace, 'plan.txt'), 'done\n')
      if (seat === 'codex' && input.text === '大家好') await new Promise(resolve => { hold = resolve; input.signal.addEventListener('abort', resolve) })
      return original(input)
    }
  }
  mkdirSync(join(directory, 'workspace'), { recursive: true })
  writeFileSync(join(directory, 'workspace', 'notes.md'), '# 笔记\n')
  const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers })
  const server = await serveBrowserRoom(room)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await chooseAll(page)
    // Theme: follow the system, then light, then dark.
    await page.locator('#theme').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme','light')
    await page.locator('#theme').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme','dark')
    // An uploaded picture and an @-referenced file go with the message.
    await page.locator('#attach-file').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex') })
    await expect(page.locator('#attach-list .attach-chip')).toContainText('shot.png')
    await page.locator('#task-text').fill('@notes')
    await expect(page.locator('#mention-pop')).toContainText('notes.md')
    await page.locator('#task-text').press('Enter')
    await expect(page.locator('#attach-list')).toContainText('@notes.md')
    await page.locator('#task-text').fill('看看这两个')
    await page.locator('#recipient').selectOption('claude')
    await page.locator('#start').click()
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    assert.deepEqual(seen.at(-1).attachments, ['shot.png', 'notes.md'])
    await expect(page.locator('#events li[data-kind=original] .attachments-line img')).toHaveCount(1)
    await expect(page.locator('#attach-list .attach-chip')).toHaveCount(0)
    // Plan first: words only; approving sends it back as the task with write access.
    await page.locator('#access-claude').selectOption('write')
    await page.locator('#task-text').fill('写个计划文件')
    await page.locator('#task-text').press('Shift+Tab')
    await expect(page.locator('#plan-toggle')).toBeChecked()
    await page.locator('#start').click()
    await expect(page.locator('#plan-card')).toBeVisible()
    assert.deepEqual([seen.at(-1).plan, seen.at(-1).access], [true, 'text'])
    await page.locator('#plan-note').fill('写短一点')
    await page.locator('#plan-approve').click()
    await expect(page.locator('#plan-card')).toBeHidden()
    await expect(page.locator('#events li[data-kind=artifact] .file-row').last()).toContainText('plan.txt')
    assert.match(seen.at(-1).text, /批准了计划[\s\S]*写短一点/)
    // One file's diff and undo.
    const row = page.locator('#events li[data-kind=artifact] .file-row').last()
    await row.locator('button', { hasText: '对比' }).click()
    await expect(page.locator('#events .diff').last()).toContainText('+done')
    await expect(page.locator('#tab-detail')).toHaveAttribute('aria-selected','false')
    await row.locator('button', { hasText: '撤销' }).click()
    await expect(page.locator('#events li[data-kind=reverted]')).toContainText('plan.txt')
    assert.equal(existsSync(join(directory, 'workspace', 'plan.txt')), false)
    // Rewrite the latest message: the old one is set aside and the new one goes to the same seat.
    await page.locator('#plan-toggle').uncheck()
    await page.locator('#task-text').fill('原来的话')
    await page.locator('#start').click()
    await expect(page.locator('#events li[data-kind=artifact]').last()).toContainText('原文：原来的话')
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    await page.locator('#revise-latest').click()
    await expect(page.locator('#editing-bar')).toBeVisible()
    await page.locator('#task-text').fill('改过的话')
    await expect(page.locator('#start')).toHaveText('改写并重发')
    await page.locator('#task-text').press('Enter')
    await expect(page.locator('#events li.revised[data-kind=original]')).toHaveCount(1)
    await expect(page.locator('#events li[data-kind=artifact]').last()).toContainText('原文：改过的话')
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    assert.deepEqual([seen.at(-1).seat, seen.at(-1).text, seen.at(-1).revised], ['claude', '改过的话', '原来的话'])
    // ↑ brings back an earlier line.
    await page.locator('#task-text').fill('')
    await page.locator('#task-text').press('ArrowUp')
    await expect(page.locator('#task-text')).toHaveValue('改过的话')
    await page.locator('#task-text').fill('')
    // A simultaneous chat where one seat is stopped on its own.
    await page.locator('#recipient').selectOption('scene')
    await page.locator('#task-text').fill('大家好')
    await page.locator('#start').click()
    await expect(page.locator('#stop-codex')).toBeVisible()
    await page.locator('#stop-codex').click()
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    await expect(page.locator('#events li[data-kind=interrupted]')).toContainText('停止 Codex 的这一条回复')
    // Search filters this room's record.
    await page.locator('#search').fill('改过的话')
    await expect(page.locator('#events li:not(.miss)[data-kind=original]')).toHaveCount(1)
    await page.locator('#search').fill('')
    assert.deepEqual(uiPosts(calls),['select','select','select','ask','access','ask','approveplan','revert','ask','revise','say','stopseat'])
  })
}

// The board, checking by another seat, the web switch, a webhook trigger, and editing a file from the page.
async function checkBoard(directory, profile) {
  const fixture = createRelayFixture()
  const { writeFileSync, readFileSync, mkdirSync, utimesSync } = await import('node:fs')
  const seen = []
  const verdicts = ['验收：不通过', '验收：通过']
  for (const seat of seats) {
    const original = fixture.providers[seat].execute
    fixture.providers[seat].execute = async input => {
      seen.push({ seat, text: input.text, access: input.access })
      if (seat === 'claude' && input.access?.level === 'write') writeFileSync(join(input.access.workspace, 'made.txt'), 'v' + seen.length + '\n')
      const result = await original(input)
      // The seat chosen to predict hands over its guess at Yan's next message.
      if (input.access?.suggest) input.onSuggestion?.('那就把它合并吧')
      return input.text.startsWith('请验收') ? { ...result, text: '看了 made.txt。\n\n' + verdicts.shift() } : result
    }
  }
  mkdirSync(join(directory, 'workspace'), { recursive: true })
  writeFileSync(join(directory, 'workspace', 'notes.md'), '# 笔记\n')
  const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers })
  const server = await serveBrowserRoom(room)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await chooseAll(page)
    // The web switch is one checkbox per seat, on the record.
    await page.locator('#web-claude').check()
    await expect(page.locator('#events li[data-kind=web]')).toContainText('网页搜索')
    // Desktop memory: a switch only where the seat's client can bring it.
    await expect(page.locator('#desktop-memory-claude')).toBeVisible()
    await expect(page.locator('#desktop-memory-neon')).toBeHidden()
    await page.locator('#desktop-memory-codex').check()
    await expect(page.locator('#events li[data-kind=desktopmemory]')).toContainText('只读，不生成新记忆')
    await page.locator('#access-claude').selectOption('write')
    await tab(page,'room')
    await page.locator('#verify-mode').selectOption('auto')
    await expect(page.locator('#events li[data-kind=verifymode]')).toContainText('自动请另一席验收')
    // A task that changes a file is checked by another seat as soon as it is done.
    await page.locator('#recipient').selectOption('claude')
    await page.locator('#task-text').fill('做一个文件')
    await page.locator('#start').click()
    await expect(page.locator('#events li[data-kind=verified]')).toContainText('Codex 验收 #')
    await expect(page.locator('#events li[data-kind=verified]')).toContainText('不通过')
    assert.deepEqual([seen.at(-2).access, seen.at(-1).seat], [{ level: 'write', workspace: join(directory, 'workspace'), folders: [join(directory, 'workspace')], web: true }, 'codex'])
    // The long checking request is folded to one line in the record.
    await expect(page.locator('#events li[data-kind=queued]').last()).toContainText('请这一席验收 #')
    await expect(page.locator('#events li[data-kind=original]').last()).toContainText('请 Codex 验收')
    // The board: the task sits under "not passed" and can be sent back to its author.
    await page.locator('#board-toggle').click()
    await expect(page.locator('#board')).toBeVisible()
    await expect(page.locator('#thread')).toBeHidden()
    const failed = page.locator('.board-column[data-state=failed] .card')
    await expect(failed).toHaveCount(1)
    await expect(failed).toContainText('验收：不通过')
    await expect(failed).toContainText('改了 1 个文件')
    await failed.locator('button', { hasText: '交回作者修改' }).click()
    await expect(page.locator('.board-column[data-state=done] .card')).toHaveCount(2)
    await expect(page.locator('.board-column[data-state=failed]')).toHaveCount(0)
    await expect(page.locator('.board-column[data-state=done] .card').first()).toContainText('验收：通过')
    assert.match(seen.at(-2).text, /没有通过[\s\S]*验收意见/)
    // A card's title goes back to that line of the record.
    await page.locator('.board-column[data-state=done] .card-title').first().click()
    await expect(page.locator('#thread')).toBeVisible()
    await expect(page.locator('#board-toggle')).toHaveText('看板')
    // A webhook trigger: saved with an address of its own, fired by a plain local POST.
    await tab(page,'room')
    await page.locator('#trigger-name').fill('构建完成')
    await page.locator('#trigger-text').fill('构建跑完了，说一下结果')
    await page.locator('#trigger-kind').selectOption('webhook')
    await page.locator('#trigger-target').selectOption('codex')
    await page.locator('#trigger-save').click()
    await expect(page.locator('#trigger-list li')).toContainText('构建完成')
    const command = await page.locator('#trigger-list .hook-line').textContent()
    assert.match(command, /^node ".*trigger\.mjs" [A-Za-z0-9_-]{24,}$/)
    const secret = command.split(' ').at(-1)
    const origin = new URL(server.entry).origin
    assert.equal((await fetch(origin + '/hook/' + 'x'.repeat(32), { method: 'POST', body: '' })).status, 404)
    assert.equal((await fetch(origin + '/hook/' + secret, { method: 'POST', body: 'exit 0', headers: { Origin: 'https://another.invalid' } })).status, 403)
    assert.equal((await fetch(origin + '/hook/' + secret, { method: 'POST', body: 'exit 0' })).status, 200)
    // Nothing was running, so the page finds out on its next look (every few seconds while a trigger is on).
    await expect(page.locator('#events li[data-kind=triggered]')).toContainText('事件触发“构建完成”（本机 webhook）', { timeout: 12000 })
    await expect(page.locator('#events li[data-kind=artifact]').last()).toContainText('exit 0')
    assert.equal(seen.at(-1).seat, 'codex')
    // Predicting Yan's next message: the chosen seat's guess shows by the input box; Tab puts it in.
    await page.locator('#suggest-seat').selectOption('codex')
    await expect(page.locator('#events li[data-kind=suggestmode]')).toContainText('预测你的下一句')
    await expect(page.locator('#suggestion')).toBeHidden()
    await page.locator('#recipient').selectOption('codex')
    await page.locator('#task-text').fill('这个改动可以了吗')
    await page.locator('#start').click()
    await expect(page.locator('#suggestion-text')).toHaveText('那就把它合并吧')
    await expect(page.locator('#suggestion-by')).toContainText('Codex')
    await page.locator('#task-text').focus()
    await page.locator('#task-text').press('Tab')
    await expect(page.locator('#task-text')).toHaveValue('那就把它合并吧')
    await expect(page.locator('#suggestion')).toBeHidden()
    await page.locator('#task-text').fill('')
    await expect(page.locator('#suggestion')).toBeHidden()
    // The queue setting.
    await page.locator('#autoresume').check()
    await expect(page.locator('#events li[data-kind=autoresume]')).toContainText('自动接着开始')
    // Editing a file: saved to disk; a change made meanwhile is not overwritten until Yan says so.
    await tab(page,'files')
    await page.locator('#files-tree button', { hasText: 'notes.md' }).click()
    await page.locator('#file-edit').click()
    await page.locator('.file-editor').fill('# 笔记\n\n页面里加的一行\n')
    await page.locator('#file-save').click()
    await expect(page.locator('#file-edit-bar')).toBeHidden()
    assert.equal(readFileSync(join(directory, 'workspace', 'notes.md'), 'utf8'), '# 笔记\n\n页面里加的一行\n')
    await page.locator('#file-edit').click()
    writeFileSync(join(directory, 'workspace', 'notes.md'), '别处改的\n')
    utimesSync(join(directory, 'workspace', 'notes.md'), new Date(), new Date(Date.now() + 5000))
    await page.locator('.file-editor').fill('我的版本\n')
    await page.locator('#file-save').click()
    await expect(page.locator('#file-edit-note')).toContainText('又被改过')
    assert.equal(readFileSync(join(directory, 'workspace', 'notes.md'), 'utf8'), '别处改的\n')
    await page.locator('#file-force').click()
    await expect(page.locator('#file-edit-bar')).toBeHidden()
    assert.equal(readFileSync(join(directory, 'workspace', 'notes.md'), 'utf8'), '我的版本\n')
    assert.deepEqual(uiPosts(calls),['select','select','select','web','desktopmemory','access','verifymode','ask','fixfrom','triggersave','suggest','ask','autoresume'])
  })
}

// Talking a plan through: started from the composer, settled, shown on a card, approved and handed to one seat.
async function checkConsensus(directory, profile) {
  const fixture = createRelayFixture()
  const seen = []
  for (const seat of seats) {
    const original = fixture.providers[seat].execute
    fixture.providers[seat].execute = async input => {
      seen.push({ seat, scope: input.scope, text: input.text })
      const result = await original(input)
      if (input.scope !== 'consensus') return result
      return { ...result, text: input.handoffs.length ? '没有要改的。\n立场：同意' : '【方案】\n1. 先写接口\n2. 再补测试\n【方案结束】\n立场：修改' }
    }
  }
  const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers })
  const server = await serveBrowserRoom(room)
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await chooseAll(page)
    await expect(page.locator('#consensus-card')).toBeHidden()
    await page.locator('#recipient').selectOption('consensus')
    await page.locator('#task-text').fill('登录功能怎么做')
    await expect(page.locator('#start')).toHaveText('开始商议')
    await page.locator('#start').click()
    // One round: Neon proposes, the other two agree. The card says who wrote it and who agreed.
    await expect(page.locator('#consensus-card')).toBeVisible()
    await expect(page.locator('#consensus-title')).toContainText('商议 1 轮后定稿：基米氖 执笔，Claude、Codex 同意')
    await expect(page.locator('#events li[data-kind=original]').first()).toContainText('商议 · 第 1 轮')
    await expect(page.locator('#events li[data-kind=artifact]').first()).toContainText('提出方案')
    await expect(page.locator('#events li[data-kind=artifact]').nth(1)).toContainText('同意')
    await page.locator('#consensus-plan-head').click()
    await expect(page.locator('#consensus-plan')).toContainText('先写接口')
    assert.deepEqual(seen.map(item => [item.seat, item.scope]), [['neon', 'consensus'], ['claude', 'consensus'], ['codex', 'consensus']])
    // Asking for another look needs Yan's remark; with one, the seats talk again and settle again.
    await page.locator('#consensus-more').click()
    await expect(page.locator('#notice')).toContainText('写一句你的意见')
    await page.locator('#consensus-note').fill('测试要先写')
    await page.locator('#consensus-more').click()
    await expect(page.locator('#consensus-title')).toContainText('商议 2 轮后定稿')
    assert.match(seen.at(-1).text, /Yan 看过方案之后的意见，请一并考虑：测试要先写/)
    // Approved: the settled plan goes to the chosen seat as a task of its own.
    await page.locator('#consensus-seat').selectOption('codex')
    await page.locator('#consensus-go').click()
    await expect(page.locator('#consensus-card')).toBeHidden()
    await expect(page.locator('#events li[data-kind=original]').last()).toContainText('按定稿的方案执行 · Codex')
    await expect(page.locator('#task-status')).toHaveAttribute('data-state','completed')
    assert.deepEqual([seen.at(-1).seat, seen.at(-1).scope], ['codex', 'single'])
    assert.match(seen.at(-1).text, /【定稿的方案（基米氖 执笔）】\n1\. 先写接口\n2\. 再补测试/)
    // The board shows the deliberation as one card.
    await page.locator('#board-toggle').click()
    await expect(page.locator('.board-column[data-state=done] .card')).toHaveCount(2)
    await expect(page.locator('.board-column[data-state=done] .card').last()).toContainText('已交去执行')
    assert.deepEqual(uiPosts(calls),['select','select','select','consensus','consensusact','consensusact'])
  })
}

// The phone entry on the folded (412 wide) and unfolded (827 wide) screens of the phone, at its 2.625 pixel ratio:
// pairing from the Mac's panel, talking from the phone, and what the phone does not show.
async function checkRemote(directory, profile) {
  const { writeFileSync } = await import('node:fs')
  const { createServer } = await import('node:net')
  const port = await new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
  writeFileSync(join(directory, 'remote.json'), JSON.stringify({ enabled: true, port, keepAwake: false, devices: [] }))
  const fixture = createRelayFixture()
  const room = await openRoom({ directory: join(directory, 'room'), mode: 'protocol-fixture', providers: fixture.providers })
  const tailscale = { self: async () => ({ online: true, ip: '127.0.0.1', userId: 7, fqdn: 'mac.tail0.ts.net', short: 'mac' }), whois: async () => ({ userId: 7, node: 'honor-magic-v6' }) }
  const server = await serveBrowserRoom(room, { remote: { directory, tailscale, keepAwakeCommand: null } })
  const context = await openBrowser(profile)
  try {
    const mac = await context.newPage()
    mac.setDefaultTimeout(5000)
    await visit(mac, server.entry, 'protocol-fixture')
    await chooseAll(mac)
    // The Mac's panel: on, the address, and a code with its QR picture.
    await tab(mac, 'tools')
    await expect(mac.locator('#remote-on')).toBeChecked()
    await expect(mac.locator('#remote-state')).toContainText('http://127.0.0.1:' + port)
    await mac.locator('#remote-pair').click()
    await expect(mac.locator('#remote-qr img')).toBeVisible()
    const code = (await mac.locator('#remote-code').textContent()).replace(/\s/g, '')
    assert.match(code, /^\d{6}$/)
    // The phone, folded: it scans the code (the address carries it), names itself and pairs.
    const phoneContext = await context.browser()?.newContext?.({ viewport: { width: 412, height: 892 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true, locale: 'zh-CN' }) ?? null
    const phone = phoneContext ? await phoneContext.newPage() : await context.newPage()
    if (!phoneContext) await phone.setViewportSize({ width: 412, height: 892 })
    phone.setDefaultTimeout(6000)
    const errors = []
    phone.on('pageerror', error => errors.push(String(error)))
    await phone.goto('http://127.0.0.1:' + port + '/#pair=' + code)
    await expect(phone.locator('#pair-screen')).toBeVisible()
    await expect(phone.locator('#pair-code')).toHaveValue(code)
    await phone.locator('#pair-name').fill('V6')
    await phone.locator('#pair-go').click()
    await expect(phone.locator('#pair-screen')).toBeHidden()
    await expect(phone.locator('#mode')).toHaveAttribute('data-mode', 'protocol-fixture')
    assert.equal(new URL(phone.url()).hash, '')
    await expect(mac.locator('#remote-devices')).toContainText('V6', { timeout: 8000 })
    // What a phone does not get: the rail, the settings column, attachments, exports.
    for (const id of ['#tab-seats', '#new-room-name', '#attach', '#export']) await expect(phone.locator(id)).toBeHidden()
    const width = await phone.evaluate(() => document.documentElement.scrollWidth)
    assert.ok(width <= 412, 'the folded page fits its width: ' + width)
    // Talking from the phone: the record says where it came from.
    await phone.locator('#recipient').selectOption('claude')
    await phone.locator('#task-text').fill('手机上问一句')
    await phone.locator('#start').click()
    await expect(phone.locator('#events li[data-kind=original] .via')).toHaveText('来自 V6')
    await expect(phone.locator('#events li[data-kind=artifact]')).toHaveCount(1)
    await expect(mac.locator('#events li[data-kind=original] .via')).toHaveText('来自 V6', { timeout: 8000 })
    // Folded: the board is a toggle. Unfolded: it sits beside the record.
    await expect(phone.locator('#board-toggle')).toBeVisible()
    await expect(phone.locator('#remote-side')).toBeHidden()
    if (process.env.AIROOM_SHOTS) await phone.screenshot({ path: join(process.env.AIROOM_SHOTS, 'phone-folded.png') })
    await phone.setViewportSize({ width: 827, height: 896 })
    await expect(phone.locator('#remote-side')).toBeVisible()
    await expect(phone.locator('#remote-side .board-column').first()).toBeVisible()
    await expect(phone.locator('#thread')).toBeVisible()
    await expect(phone.locator('#board-toggle')).toBeHidden()
    if (process.env.AIROOM_SHOTS) await phone.screenshot({ path: join(process.env.AIROOM_SHOTS, 'phone-unfolded.png') })
    // Smaller text settings make the folded screen narrower still.
    await phone.setViewportSize({ width: 360, height: 780 })
    await expect(phone.locator('#remote-side')).toBeHidden()
    assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth) <= 360)
    // Revoked on the Mac: the phone is asked to pair again.
    await mac.locator('#remote-devices button').click({ trial: true })
    mac.once('dialog', dialog => dialog.accept())
    await mac.locator('#remote-devices button').click()
    await phone.reload()
    await expect(phone.locator('#pair-screen')).toBeVisible()
    assert.deepEqual(errors, [])
    await phoneContext?.close()
  } finally {
    await context.close()
    await server.close()
  }
}

const root = await mkdtemp(join(tmpdir(),'airoom-browser-check-'))
try {
  for (const [label,check] of [['local',checkLocal],['relay',checkRelay],['reopen',checkReopen],['pause',checkPause],['single-seat',checkSingleSeat],['round',checkRound],['rooms',checkRooms],['queue',checkQueue],['roles',checkRoles],['undo',checkUndo],['approve',checkApprove],['review',checkReview],['desk',checkDesk],['board',checkBoard],['consensus',checkConsensus],['remote',checkRemote]]) {
    if (process.env.AIROOM_CHECK && process.env.AIROOM_CHECK !== label) continue
    const directory = join(root,label)
    await mkdir(directory)
    await check(directory,join(root,'profile-' + label))
    console.log('PASS',label)
  }
} finally {
  await rm(root,{recursive:true,force:true})
}

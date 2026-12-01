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
const eventButton = (page, kind) => page.locator('#events button[data-kind="' + kind + '"]')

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

async function chooseAll(page) {
  for (const seat of seats) {
    const { model, effort } = fixtureSelections[seat]
    await page.locator('#model-' + seat).fill(model)
    await page.locator('#effort-' + seat).fill(effort)
    await page.locator('#save-' + seat).click()
    await expect(page.locator('#selected-' + seat)).toHaveText('已保存 · ' + model + ' · ' + effort)
  }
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
            continue: ['revision','type'], pause: ['revision','type'], abort: ['revision','type']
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

function uiPosts(calls) {
  return calls.filter(type => type !== 'GET')
}

async function checkLocal(directory, profile) {
  const server = await serveRoom(directory)
  await withSurface(server,profile,async (page,calls) => {
    await page.goto(new URL(server.entry).origin)
    await expect(page.locator('#notice')).toContainText('启动窗口')
    assert.equal(calls.length, 0, '缺少启动片段不得向房间 API 发请求')
    await visit(page,server.entry,'local')
    for (const seat of seats) {
      await expect(page.locator('#model-' + seat)).toHaveValue('')
      await expect(page.locator('#effort-' + seat)).toHaveValue('')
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
    for (const seat of seats) await expect(page.locator('#model-' + seat)).toHaveValue(fixtureSelections[seat].model)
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
  const {fixture,server} = await startFixture(directory, {duplicateReceipts:true})
  await withSurface(server,profile,async (page,calls) => {
    await visit(page,server.entry,'protocol-fixture')
    await chooseAll(page)
    await start(page,'completed')
    await expect(eventButton(page,'artifact')).toHaveCount(3)
    await expect(eventButton(page,'handoff')).toHaveCount(2)
    await expect(eventButton(page,'receipt')).toHaveCount(3)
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
      const {model,effort} = fixtureSelections[seat]
      await page.locator('#model-' + seat).fill(model)
      await page.locator('#effort-' + seat).fill(effort)
      await page.locator('#save-' + seat).click()
      await expect(page.locator('#selected-' + seat)).toHaveText('已保存 · ' + model + ' · ' + effort)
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

const root = await mkdtemp(join(tmpdir(),'airoom-browser-check-'))
try {
  for (const [label,check] of [['local',checkLocal],['relay',checkRelay],['reopen',checkReopen],['pause',checkPause],['single-seat',checkSingleSeat]]) {
    const directory = join(root,label)
    await mkdir(directory)
    await check(directory,join(root,'profile-' + label))
    console.log('PASS',label)
  }
} finally {
  await rm(root,{recursive:true,force:true})
}

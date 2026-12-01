// Exercise the distributed client through visible controls, with a fresh room per case.
import assert from 'node:assert/strict'
import { access, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium, firefox, webkit } from 'playwright'
import { expect } from 'playwright/test'

const project = fileURLToPath(new URL('../', import.meta.url))
const output = path.join(project, '.qa/browser')
const url = new URL(process.env.AI_ROOM_URL || pathToFileURL(path.join(project, 'dist/index.html')).href)
const local = new Set(['localhost', '127.0.0.1', '[::1]'])
assert(url.protocol === 'file:' || (url.protocol === 'http:' && local.has(url.hostname)), 'Local URL required')
const artifactSha256 = url.protocol === 'file:'
  ? createHash('sha256').update(await readFile(fileURLToPath(url))).digest('hex')
  : undefined
await mkdir(path.join(output, 'tmp'), { recursive: true })
process.env.TMPDIR = path.join(output, 'tmp')

// A preinstalled Chromium headless shell can run without macOS window registration.
const cache = path.join(homedir(), '.cache/puppeteer/chrome-headless-shell')
async function cachedMacShell() {
  if (process.platform !== 'darwin') return undefined
  for (const build of (await readdir(cache).catch(() => [])).sort().reverse()) {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
    const bin = path.join(cache, build, 'chrome-headless-shell-mac-' + arch, 'chrome-headless-shell')
    if (await access(bin).then(() => true, () => false)) return bin
  }
}
const shellPath = process.env.AI_ROOM_CHROME_BIN || await cachedMacShell()
const engine = process.env.AI_ROOM_BROWSER || (shellPath ? 'local-shell' : process.platform === 'darwin' ? 'chrome' : 'chromium')
const browsers = { chrome: chromium, chromium, firefox, webkit, 'local-shell': chromium }
assert(Object.hasOwn(browsers, engine), `Unknown local browser: ${engine}`)
if (engine === 'local-shell') assert(shellPath, 'Set AI_ROOM_CHROME_BIN to an existing headless shell')
function launch() {
  const args = ['--disable-background-networking', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost']
  if (engine === 'local-shell') args.push('--single-process', '--no-zygote', '--disable-gpu')
  return browsers[engine].launch({
    timeout: 10000, headless: true, downloadsPath: path.join(output, 'tmp'),
    ...(engine === 'chrome' ? { channel: 'chrome' } : {}),
    ...(engine === 'local-shell' ? { executablePath: shellPath } : {}),
    ...(browsers[engine] === chromium ? { args } : {}),
  })
}
const results = []
const button = (page, name) => page.getByRole('button', { name, exact: true })
const status = (page) => page.getByTestId('room-status')
const eventRows = (page) => page.locator('[data-seq][data-actor][data-kind]')

function waitStatus(page, state) {
  return expect(status(page)).toHaveAttribute('data-status', state)
}
async function script(page, id) {
  await button(page, '选择剧本').click()
  await page.locator(`button[data-scenario="${id}"]`).click()
}
async function tick(page, steps = 1) {
  // Drive the lab's own scheduled timers; do not call the room implementation.
  for (let n = 0; n < steps; n++) await page.clock.runFor(2000)
}
async function send(page, text) {
  await page.getByRole('textbox', { name: '群聊消息' }).fill(text)
  await button(page, '发送消息').click()
}
function visibleLedger(page) {
  return eventRows(page).evaluateAll(rows => rows.map(row => ({
    seq: Number(row.dataset.seq), actor: row.dataset.actor, kind: row.dataset.kind,
    text: row.querySelector('[data-event-text]')?.textContent,
  })))
}
async function unchangedAfterTime(page) {
  const prior = await visibleLedger(page)
  await tick(page, 4)
  assert.deepEqual(await visibleLedger(page), prior)
}
async function runCase(name, fn, { controlledClock = true } = {}) {
  const browser = await launch()
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 }, locale: 'zh-CN',
    reducedMotion: 'reduce', acceptDownloads: true, serviceWorkers: 'block',
  })
  const errors = []
  const remoteRequests = []
  await context.route('**/*', route => {
    const target = new URL(route.request().url())
    if (['file:', 'data:', 'blob:'].includes(target.protocol) ||
      (url.protocol === 'http:' && target.origin === url.origin)) return route.continue()
    remoteRequests.push(target.origin)
    return route.abort()
  })
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(5000)
  try {
    if (controlledClock) {
      await page.clock.install({ time: new Date('2026-12-01T10:00:00Z') })
      await page.clock.pauseAt(new Date('2026-12-01T10:00:01Z'))
    }
    await page.goto(url.href)
    await expect(status(page)).toBeVisible()
    await fn(page)
    assert.deepEqual(errors, [], 'Browser runtime errors')
    assert.deepEqual(remoteRequests, [], 'Unexpected nonlocal request')
    await rm(path.join(output, `${name}-failed.png`), { force: true })
    results.push({ name, result: 'passed' })
    console.log(`PASS  ${name}`)
  } catch (error) {
    await page.screenshot({ path: path.join(output, `${name}-failed.png`), timeout: 2500 }).catch(() => {})
    results.push({ name, result: 'failed', reason: String(error), errors, remoteRequests })
    console.error(`FAIL  ${name}\n${error}`)
  } finally { await browser.close() }
}

async function downloadCheckpoint(page, id) {
  const [file] = await Promise.all([
    page.waitForEvent('download'), button(page, `导出 ${id}`).click(),
  ])
  assert(file.suggestedFilename().endsWith('.jsonl'))
  const target = path.join(output, path.basename(file.suggestedFilename()))
  await file.saveAs(target)
  await file.delete()
  const raw = await readFile(target, 'utf8')
  const [header, ...events] = raw.trimEnd().split('\n').map(line => JSON.parse(line))
  assert.equal(header.type, 'checkpoint')
  assert.equal(header.id, id)
  assert.equal(typeof header.summary, 'string')
  assert(header.summary.length > 0)
  assert(Array.isArray(header.handoff_refs))
  assert.deepEqual(Object.keys(header.native_session_map).sort(), ['claude', 'codex', 'neon'])
  assert.equal(events.length, header.to_seq - header.from_seq + 1)
  for (const [i, event] of events.entries()) {
    assert.equal(event.type, 'event')
    assert.equal(event.seq, header.from_seq + i)
    assert.equal(typeof event.event_id, 'string')
    assert.equal(typeof event.idempotency_key, 'string')
    assert(Object.hasOwn(event, 'task_id'))
    assert.equal(typeof event.text, 'string')
    assert(Array.isArray(event.attachments) && Array.isArray(event.handoff_refs))
    assert.deepEqual(Object.keys(event.native_session_map).sort(), ['claude', 'codex', 'neon'])
  }
  assert.equal(new Set(events.map(event => event.event_id)).size, events.length)
  return { filename: file.suggestedFilename(), header, events }
}

try {
  await runCase('01-success', async page => {
    await page.screenshot({ path: path.join(output, 'desktop.png') })
    await send(page, '把这条记作上下文。')
    await waitStatus(page, 'idle')
    const quiet = await visibleLedger(page)
    assert.equal(quiet.length, 1)
    assert.equal(quiet[0].actor, 'yan')
    await unchangedAfterTime(page)
    await send(page, '@Neon 请一起整理当前需求')
    await waitStatus(page, 'running')
    await expect(status(page)).toHaveAttribute('data-hops', '0')
    await tick(page)
    await expect(status(page)).toHaveAttribute('data-hops', '1')
    await tick(page)
    await expect(status(page)).toHaveAttribute('data-hops', '2')
    await tick(page)
    await waitStatus(page, 'completed')
    const rows = await visibleLedger(page)
    assert(rows.some(row => row.kind === 'handoff' && row.text?.includes('Claude')))
    assert(rows.some(row => row.kind === 'handoff' && row.text?.includes('Codex')))
    await script(page, 'hop_limit')
    await tick(page, 5)
    await waitStatus(page, 'hop_limit')
    await expect(status(page)).toHaveAttribute('data-hops', '3')
    await unchangedAfterTime(page)
  })
  await runCase('02-approval-pause', async page => {
    await script(page, 'approval')
    await button(page, '全局暂停').click()
    await waitStatus(page, 'paused')
    await unchangedAfterTime(page)
    await button(page, '继续任务').click()
    await tick(page)
    await waitStatus(page, 'awaiting_approval')
    await button(page, '拒绝并中止').click()
    await waitStatus(page, 'aborted')
    await unchangedAfterTime(page)
  })
  await runCase('03-scope', async page => {
    await script(page, 'scope')
    await tick(page)
    await waitStatus(page, 'awaiting_approval')
    await unchangedAfterTime(page)
    const writesBefore = (await visibleLedger(page)).filter(e => e.kind === 'write').length
    await button(page, '批准此次操作').click()
    await tick(page, 3)
    const writesAfter = (await visibleLedger(page)).filter(e => e.kind === 'write').length
    assert(writesAfter > writesBefore, 'A permitted operation should leave a write record')
  })
  await runCase('04-quota', async page => {
    await script(page, 'quota')
    await tick(page, 3)
    await waitStatus(page, 'quota_exhausted')
    const quotaRow = (await visibleLedger(page)).findLast(row => /额度/.test(row.text || ''))
    assert.match(quotaRow?.text || '', /Neon|Claude|Codex/i)
    await unchangedAfterTime(page)
  })
  await runCase('05-contention', async page => {
    await script(page, 'contention')
    await expect(status(page)).toHaveAttribute('data-writer', 'neon')
    await tick(page)
    await expect(status(page)).toHaveAttribute('data-writer', 'neon')
    assert((await visibleLedger(page)).some(row => row.kind === 'blocked' && row.actor === 'system'))
    await button(page, '移交给 Claude').click()
    await expect(status(page)).toHaveAttribute('data-writer', 'claude')
    await button(page, '模拟写入').click()
    assert((await visibleLedger(page)).some(row => row.kind === 'write' && row.actor === 'claude'))
  })
  await runCase('06-recovery', async page => {
    await script(page, 'recovery')
    await tick(page)
    const before = await visibleLedger(page)
    const writer = await status(page).getAttribute('data-writer')
    assert(writer)
    await button(page, '刷新页面').click()
    await waitStatus(page, 'interrupted_needs_review')
    await expect(status(page)).toHaveAttribute('data-writer', writer)
    const after = await visibleLedger(page)
    assert.deepEqual(after.slice(0, before.length), before)
    assert(after.length > before.length)
    assert(after.at(-1).seq > before.at(-1).seq)
    await unchangedAfterTime(page)
    await page.reload()
    await waitStatus(page, 'interrupted_needs_review')
    assert.deepEqual(await visibleLedger(page), after)
    await page.screenshot({ path: path.join(output, 'recovery.png') })
    await button(page, '已核对，继续').click()
    await tick(page, 3)
    const resumed = await visibleLedger(page)
    assert(resumed.slice(after.length).every(row => row.kind !== 'write'), 'Unknown write must not run again')
  })
  await runCase('07-checkpoints', async page => {
    await send(page, '检查逐行导出的原文。')
    await script(page, 'checkpoints')
    const before = await visibleLedger(page)
    await tick(page, 5)
    const list = page.locator('[data-checkpoint]')
    await expect(list).toHaveCount(2)
    const ids = await list.evaluateAll(rows => rows.map(row => row.dataset.checkpoint))
    assert.equal(new Set(ids).size, 2)
    const after = await visibleLedger(page)
    assert.deepEqual(after.slice(0, before.length), before)
    const cached = new Map(after.map(row => [row.seq, row]))
    const files = []
    for (const id of ids) {
      const file = await downloadCheckpoint(page, id)
      files.push(file)
      assert(file.events.length > 0)
      for (const { seq, actor, kind, text } of file.events)
        assert.deepEqual(cached.get(seq), { seq, actor, kind, text })
    }
    assert.notEqual(files[0].filename, files[1].filename)
    const common = new Map(files[0].events.map(event => [event.seq, event]))
    for (const event of files[1].events) {
      if (common.has(event.seq)) assert.deepEqual(event, common.get(event.seq))
    }
    assert.deepEqual(await visibleLedger(page), after)
    await page.screenshot({ path: path.join(output, 'checkpoints.png') })
  })
  await runCase('08-narrow-screen', async page => {
    await page.setViewportSize({ width: 390, height: 844 })
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    await send(page, '手机窄屏消息')
    await button(page, '切换检视器').click()
    await expect(button(page, '创建 Checkpoint')).toBeVisible()
    await button(page, '创建 Checkpoint').click()
    await expect(page.locator('[data-checkpoint]')).toHaveCount(1)
    await page.screenshot({ path: path.join(output, 'mobile.png') })
  })
  await runCase('09-empty-room-pause', async page => {
    await button(page, '全局暂停').click()
    await send(page, '@Neon 暂停中尝试发起任务')
    await expect(button(page, '解除全局暂停')).toBeVisible()
    await unchangedAfterTime(page)
    const paused = await visibleLedger(page)
    assert(paused.some(event => event.kind === 'blocked'))
    assert(paused.every(event => event.actor === 'system' || event.actor === 'yan'))
    await button(page, '解除全局暂停').click()
    await send(page, '@Neon 恢复后开始')
    await waitStatus(page, 'running')
  })
  await runCase('10-configured-task-scope', async page => {
    await button(page, '选择剧本').click()
    const menu = page.getByRole('dialog')
    await menu.locator('summary').filter({ hasText: '本次任务权限范围' }).click()
    const permit = menu.getByRole('checkbox', { name: '写入交接文档' })
    await permit.check()
    await menu.locator('button[data-scenario="scope"]').click()
    await tick(page, 3)
    await waitStatus(page, 'completed')
    const first = await visibleLedger(page)
    assert(!first.some(event => event.kind === 'approval'))
    assert(first.some(event => event.kind === 'write'))
    await script(page, 'scope')
    await tick(page)
    await waitStatus(page, 'awaiting_approval')
  })
  await runCase('11-paused-approval-mobile-recovery', async page => {
    await page.setViewportSize({ width: 390, height: 844 })
    await script(page, 'scope')
    await tick(page)
    await expect(button(page, '批准此次操作')).toBeVisible()
    await button(page, '全局暂停').click()
    await page.reload()
    await expect(button(page, '已核对，继续')).toBeDisabled()
    await expect(button(page, '解除全局暂停')).toBeVisible()
    const before = await visibleLedger(page)
    await unchangedAfterTime(page)
    await page.screenshot({ path: path.join(output, 'mobile-recovery.png') })
    await button(page, '解除全局暂停').click()
    await button(page, '已核对，继续').click()
    await expect(button(page, '批准此次操作')).toBeVisible()
    await unchangedAfterTime(page)
    const after = await visibleLedger(page)
    assert(after.slice(before.length).every(event => event.kind !== 'write'))
    await button(page, '拒绝并中止').click()
    await button(page, '切换检视器').click()
    await waitStatus(page, 'aborted')
  })
  await runCase('12-wall-clock-entry', async page => {
    // At least one real-time run uses the on-screen launch card and native timers.
    await button(page, '试运行正常接力').click()
    await expect(status(page)).toHaveAttribute('data-status', 'completed', { timeout: 10000 })
    await expect(status(page)).toHaveAttribute('data-hops', '2')
  }, { controlledClock: false })
  await runCase('13-mentions-inspector-references', async page => {
    await button(page, '提及成员').click()
    await button(page, '@Neon').click()
    const input = page.getByRole('textbox', { name: '群聊消息' })
    await expect(input).toHaveValue('@Neon ')
    await input.press('End')
    await input.pressSequentially('verify')
    await button(page, '发送消息').click()
    await tick(page, 3)
    await waitStatus(page, 'completed')
    const handoff = eventRows(page).filter({ hasText: '@Claude，' }).first()
    await handoff.getByRole('button', { name: /查看原文/ }).click()
    const inspection = page.locator('.inspection-content')
    assert((await inspection.innerText()).includes(await handoff.locator('[data-event-text]').innerText()))
    await inspection.locator('summary').filter({ hasText: '事件字段' }).click()
    const fields = JSON.parse(await inspection.locator('pre').innerText())
    assert.equal(fields.seq, Number(await handoff.getAttribute('data-seq')))
    await button(page, '交接').click()
    await inspection.locator('summary').filter({ hasText: '接力说明.md' }).click()
    await expect(inspection.getByText(fields.handoff_refs[0].text, { exact: true })).toBeVisible()

    // A permitted handoff write exposes its document; a high-risk replacement exposes its attachment.
    for (const [scenario, tab, docName] of [
      ['scope', '交接', '交接记录.md'], ['approval', '附件', '房间草稿.md'],
    ]) {
      await script(page, scenario)
      await tick(page)
      await button(page, '批准此次操作').click()
      await tick(page, 2)
      await waitStatus(page, 'completed')
      const write = page.locator('[data-kind="write"]').last()
      await write.locator('summary').click()
      await expect(write.locator('[data-event-text]')).toBeVisible()
      await write.getByRole('button', { name: /份引用/ }).click()
      await button(page, tab).click()
      await inspection.locator('summary').filter({ hasText: docName }).click()
      await expect(inspection.locator('.document-ref p')).toContainText('由 Neon 提交')
    }
  })
} finally {
  await writeFile(path.join(output, 'results.json'), JSON.stringify({ engine, artifactSha256, results }, null, 2) + '\n')
}
if (results.some(test => test.result === 'failed')) process.exitCode = 1

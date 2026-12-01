import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect } from 'playwright/test'

// Only UI actions and actual downloaded files are used to inspect the room.
const shortcut = new URL('./review.html', import.meta.url)
const entry = shortcut
const evidenceDir = fileURLToPath(new URL('./review-evidence', import.meta.url))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const previewDigest = sha256(await readFile(entry))
const originalTmp = process.env.TMPDIR
const scratch = await mkdtemp(path.join(tmpdir(), 'ai-room-relay-qa-'))
const profile = path.join(scratch, 'isolated-profile')
process.env.TMPDIR = scratch
const checks = []
const errors = []
const outbound = []
let context
let page

async function localChrome() {
  if (process.env.AI_ROOM_CHROME_BIN) return process.env.AI_ROOM_CHROME_BIN
  if (process.platform !== 'darwin') return undefined
  const cache = path.join(homedir(), '.cache/puppeteer/chrome-headless-shell')
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  for (const dir of (await readdir(cache).catch(() => [])).sort().reverse()) {
    const shell = path.join(cache, dir, 'chrome-headless-shell-mac-' + arch, 'chrome-headless-shell')
    if (await access(shell).then(() => true, () => false)) return shell
  }
}

const executablePath = await localChrome()
async function openBrowser(url = entry, userDataDir = profile) {
  // Relaunch the process with the same disposable profile to exercise real disk recovery.
  await context?.close()
  context = await chromium.launchPersistentContext(userDataDir, {
    executablePath, timeout: 10000, headless: true, acceptDownloads: true,
    locale: 'zh-CN', reducedMotion: 'reduce', serviceWorkers: 'block', offline: true,
    viewport: { width: 1440, height: 900 },
    args: [
      '--disable-background-networking', '--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      ...(executablePath ? ['--single-process', '--no-zygote', '--disable-gpu'] : []),
    ],
  })
  await context.route('**/*', route => {
    const target = new URL(route.request().url())
    if (['file:', 'data:', 'blob:'].includes(target.protocol)) return route.continue()
    outbound.push(target.origin)
    return route.abort()
  })
  await context.routeWebSocket('**/*', socket => {
    outbound.push(new URL(socket.url()).origin)
    socket.close()
  })
  page = context.pages()[0] ?? await context.newPage()
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text())
  })
  page.setDefaultTimeout(6000)
  await page.goto(url.href)
  await page.waitForURL(entry.href)
}

const button = name => page.getByRole('button', { name, exact: true })
const select = name => page.getByRole('combobox', { name, exact: true })
function pass(name, detail = {}) {
  checks.push({ name, ...detail })
  console.log('PASS  ' + name)
}

async function downloadArchive() {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    button('导出任务归档').click(),
  ])
  assert.match(download.suggestedFilename(), /\.jsonl$/)
  const stream = await download.createReadStream()
  assert(stream, 'Browser download did not produce a readable file')
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  await download.delete()
  const bytes = Buffer.concat(chunks)
  const raw = bytes.toString('utf8')
  const lines = raw.trimEnd().split('\n').map(line => JSON.parse(line))
  assert(lines.length > 1, 'Expected one JSON object per line')
  assert.equal(lines[0].format, 'ai-room-relay-jsonl')
  assert.equal(lines[0].version, 1)
  assert.equal(lines[0].event_count, lines.length - 1)
  assert.equal(lines[0].sha256, sha256(raw.slice(raw.indexOf('\n') + 1)))
  return { bytes, lines, filename: download.suggestedFilename() }
}

async function writeEvidence(archives) {
  assert.deepEqual(outbound, [], 'External connection attempts')
  assert.deepEqual(errors, [], 'Browser errors or CSP violations')
  assert.equal(sha256(await readFile(entry)), previewDigest, 'Preview changed during QA; rerun against the final build')
  await mkdir(evidenceDir, { recursive: true })
  const saved = {}
  for (const [file, archive] of Object.entries(archives)) {
    await writeFile(path.join(evidenceDir, file), archive.bytes)
    saved[file] = { task_id: archive.lines[0].task_id, sha256: sha256(archive.bytes) }
  }
  await writeFile(path.join(evidenceDir, 'browser-results.json'), JSON.stringify({
    entry: 'p1/relay/review.html', entry_sha256: previewDigest,
    browser: await page.evaluate(() => navigator.userAgent), external_requests: outbound.length,
    browser_errors: errors.length, archives: saved, checks,
  }, null, 2) + '\n')
}

const original = '请整理本轮草稿，交给 Claude 评阅，再请 Codex 核对。'
const route = [
  ['neon', 'Neon', 'Gemini 4 Neon', 'High'],
  ['claude', 'Claude', 'Claude Sonnet 4.6', 'Medium'],
  ['codex', 'Codex', 'GPT-6.2 Astra', 'High'],
]
async function setChoices() {
  for (const [, seat, model, tier] of route) {
    const control = select(seat + ' 模型与档位')
    await expect(control).toHaveValue('')
    await control.selectOption({ label: model + ' · ' + tier })
  }
}
async function expectChoices() {
  for (const [, seat, model, tier] of route) {
    await expect(select(seat + ' 模型与档位').locator('option:checked')).toHaveText(model + ' · ' + tier)
  }
}
function status() { return page.getByTestId('task-status') }
async function waitStatus(value) {
  await expect(status()).toHaveAttribute('data-status', value, { timeout: 18000 })
}
function events(kind) { return page.locator('[data-event-id][data-kind="' + kind + '"]') }
async function start(plan, text = original) {
  await page.getByRole('textbox', { name: '模拟任务原文' }).fill(text)
  await select('接力剧本').selectOption(plan)
  await button('开始三席接力').click()
}
async function countsInView() {
  return {
    dispatch: await events('dispatch').count(), artifacts: await events('artifact').count(),
    receipts: await events('receipt').count(), handoffs: await events('handoff').count(),
  }
}
const clockPages = new WeakSet()
async function unchangedWhileIdle(expected) {
  // Advance the room's own timers far beyond several stages; never call its state machine.
  if (!clockPages.has(page)) {
    await page.clock.install()
    clockPages.add(page)
  }
  await page.clock.runFor(15000)
  await page.clock.resume()
  assert.deepEqual(await countsInView(), expected, 'A stopped room must not execute or retry')
}
const taskRows = (rows, taskId) => rows.filter(row => row.task_id === taskId && row.event_id)
function assertTrace(rows, id, text) {
  const task = taskRows(rows, id)
  const byKind = kind => task.filter(row => row.kind === kind)
  assert.equal(byKind('original').length, 1)
  assert.equal(byKind('original')[0].text, text)
  assert.equal(byKind('dispatch').length, 3)
  assert.equal(byKind('artifact').length, 3)
  assert.equal(byKind('receipt').length, 3)
  assert.equal(byKind('handoff').length, 2)
  assert.equal(byKind('complete').length, 1)
  const ids = task.map(row => row.event_id)
  assert.equal(new Set(ids).size, ids.length)
  const opIds = byKind('dispatch').map(row => row.op_id)
  assert.equal(new Set(opIds).size, 3)
  for (const [i, [agent, , model, tier]] of route.entries()) {
    const intent = byKind('dispatch')[i]
    assert.equal(intent.agent, agent)
    assert.deepEqual([intent.choice.model, intent.choice.tier], [model, tier])
    const product = byKind('artifact').find(row => row.op_id === intent.op_id)
    const receipt = byKind('receipt').find(row => row.op_id === intent.op_id)
    assert(product?.attachments.some(item => item.name && item.text), 'Missing stored stage artifact')
    assert(receipt, 'Missing matched receipt')
    assert(product.seq > intent.seq && receipt.seq > product.seq)
    assert(product.refs.includes(byKind('original')[0].event_id))
    assert(product.refs.includes(intent.event_id))
    assert(receipt.refs.includes(product.event_id))
    if (i > 0) {
      assert(product.refs.includes(byKind('artifact')[i - 1].event_id))
      assert(product.refs.includes(byKind('handoff')[i - 1].event_id))
    }
    if (i < 2) assert(byKind('handoff')[i].handoff_refs.includes(product.event_id))
  }
  for (const event of task) {
    for (const ref of [...event.refs, ...event.handoff_refs]) {
      assert(task.some(previous => previous.seq < event.seq && previous.event_id === ref),
        'Expected reference to an earlier same-task event: ' + ref)
    }
    assert(event.idempotency_key)
  }
  return { task_id: id, operation_ids: opIds, dispatches: 3, artifacts: 3, receipts: 3, handoffs: 2 }
}

async function checkImported(archive, expectedId) {
  const before = await countsInView()
  await page.getByLabel('打开任务归档', { exact: true }).setInputFiles({
    name: archive.filename, mimeType: 'application/x-ndjson', buffer: archive.bytes,
  })
  const viewer = page.getByTestId('archive-view')
  await expect(viewer).toBeVisible()
  const rows = taskRows(archive.lines, expectedId)
  for (const event of rows) {
    const row = viewer.locator('[data-event-id="' + event.event_id + '"]')
    await expect(row).toHaveAttribute('data-seq', String(event.seq))
    for (const attachment of event.attachments) {
      const item = row.locator('[data-attachment-id="' + attachment.id + '"]')
      await expect(item).toContainText(attachment.name)
      await expect(item).toContainText(attachment.text)
    }
  }
  await expect(page.getByRole('button', { name: /批准执行|核对后继续|开始三席接力|中止任务|模拟重复回执/ })).toHaveCount(0)
  await expect(select('Neon 模型与档位')).toHaveCount(0)
  const handoff = rows.find(row => row.kind === 'handoff')
  const previous = handoff.handoff_refs[0]
  await viewer.locator('[data-event-id="' + handoff.event_id + '"]').getByRole('link',
    { name: previous, exact: true }).last().click()
  assert(page.url().endsWith('#archive-' + previous), 'The handoff reference must reach its source product')
  await button('关闭归档').click()
  assert.deepEqual(await countsInView(), before)
}

async function checkTwoTabs() {
  const other = await context.newPage()
  await other.goto(entry.href)
  await expect(other.getByRole('alert')).toContainText(/另|已打开/)
  await expect(other.getByRole('button', { name: '开始三席接力' })).toHaveCount(0)
  await other.close()
}

async function verify() {
  await openBrowser(shortcut)
  await setChoices()
  await start('normal')
  await waitStatus('completed')
  const id = await status().getAttribute('data-task-id')
  const good = await downloadArchive()
  const trace = assertTrace(good.lines, id, original)
  pass('One task traversed the three selected seats with traceable original, artifacts and handoffs', trace)
  await button('模拟重复回执').click()
  assert.deepEqual((await downloadArchive()).bytes, good.bytes, 'Duplicate ACK changed the ledger')
  await checkTwoTabs()
  await openBrowser(shortcut)
  await waitStatus('completed')
  await expectChoices()
  assert.deepEqual((await downloadArchive()).bytes, good.bytes, 'Reopening changed the archived original')
  await checkImported(good, id)
  assert.deepEqual((await downloadArchive()).bytes, good.bytes, 'Reading the archive mutated the live room')
  const tampered = Buffer.from(good.bytes.toString('utf8').replace(original, '篡改的模拟原文'))
  assert(!tampered.equals(good.bytes))
  await page.getByLabel('打开任务归档', { exact: true }).setInputFiles({
    name: 'tampered.jsonl', mimeType: 'application/x-ndjson', buffer: tampered,
  })
  await expect(page.getByText(/SHA-256 不匹配/)).toBeVisible()
  await expect(page.getByTestId('archive-view')).toHaveCount(0)
  assert.deepEqual((await downloadArchive()).bytes, good.bytes, 'Rejected input changed the live ledger')
  pass('Duplicate ACK, a second tab, restart and read-only archive inspection preserved the completed ledger')

  await start('decision')
  await waitStatus('awaiting_decision')
  const awaiting = await countsInView()
  assert.equal(awaiting.dispatch, 1)
  await unchangedWhileIdle(awaiting)
  await openBrowser(shortcut)
  await waitStatus('interrupted_needs_review')
  await unchangedWhileIdle(awaiting)
  await button('核对后继续').click()
  await waitStatus('awaiting_decision')
  assert.equal((await countsInView()).dispatch, 1, 'Reconciliation cannot grant Yan approval')
  await button('拒绝并中止').click()
  await waitStatus('aborted')
  assert.equal((await countsInView()).dispatch, 1)
  pass('A pending decision survived restart and review without implied approval; explicit rejection aborted before Claude')

  await start('decision')
  await waitStatus('awaiting_decision')
  await button('批准执行').click()
  await waitStatus('completed')
  const approved = await downloadArchive()
  assertTrace(approved.lines, await status().getAttribute('data-task-id'), original)
  pass('Explicit approval allowed only the remaining stages to complete')

  await select('Claude 可用性').selectOption('unavailable')
  await start('normal')
  await waitStatus('blocked')
  assert.equal((await countsInView()).dispatch, 1)
  await expectChoices()
  await expect(page.getByRole('region', { name: '接力进度' })).toContainText('不可用')
  await select('Claude 可用性').selectOption('ready')
  const blocked = await countsInView()
  await unchangedWhileIdle(blocked)
  await waitStatus('blocked')
  await button('核对后继续').click()
  await waitStatus('completed')
  const available = await downloadArchive()
  assertTrace(available.lines, await status().getAttribute('data-task-id'), original)
  pass('An unavailable chosen model blocked the handoff; restoring availability alone sent nothing')

  await start('lost_receipt')
  await waitStatus('interrupted_needs_review')
  const lostId = await status().getAttribute('data-task-id')
  const lost = await countsInView()
  assert.deepEqual(lost, { dispatch: 2, artifacts: 2, receipts: 1, handoffs: 1 })
  await openBrowser(shortcut)
  await waitStatus('interrupted_needs_review')
  assert.equal(await status().getAttribute('data-task-id'), lostId)
  await unchangedWhileIdle(lost)
  await expectChoices()
  await button('核对后继续').click()
  await waitStatus('completed')
  const recovered = await downloadArchive()
  const restored = assertTrace(recovered.lines, lostId, original)
  pass('A committed Claude output survived a lost ACK and browser restart; review continued to Codex without rerunning Claude', restored)

  await start('unknown')
  await waitStatus('interrupted_needs_review')
  const unknownId = await status().getAttribute('data-task-id')
  const unknown = await countsInView()
  assert.deepEqual(unknown, { dispatch: 2, artifacts: 1, receipts: 1, handoffs: 1 })
  await openBrowser()
  await waitStatus('interrupted_needs_review')
  assert.equal(await status().getAttribute('data-task-id'), unknownId)
  await unchangedWhileIdle(unknown)
  assert(!await button('核对后继续').isEnabled({ timeout: 500 }).catch(() => false))
  await button('模拟重复回执').click()
  await unchangedWhileIdle(unknown)
  await button('中止任务').click()
  await waitStatus('aborted')
  const terminal = await downloadArchive()
  const aborted = taskRows(terminal.lines, unknownId)
  assert.equal(aborted.filter(row => row.agent === 'claude' && row.kind === 'dispatch').length, 1)
  assert.equal(aborted.filter(row => row.agent === 'claude' && row.kind === 'artifact').length, 0)
  assert.equal(aborted.filter(row => row.agent === 'codex' && row.kind === 'dispatch').length, 0)
  pass('An unknown Claude outcome without proof stayed stopped across restart and duplicate receipt, then aborted explicitly', {
    task_id: unknownId, claude_dispatches: 1, claude_artifacts: 0, codex_dispatches: 0,
  })
  // Stop before any stage has been issued, then resume only the consistently unissued work.
  await start('normal')
  await button('模拟断线').click()
  await waitStatus('interrupted_needs_review')
  const disconnected = await countsInView()
  assert.equal(disconnected.dispatch, 0)
  await unchangedWhileIdle(disconnected)
  await button('核对后继续').click()
  await waitStatus('completed')
  const reconnect = await downloadArchive()
  assertTrace(reconnect.lines, await status().getAttribute('data-task-id'), original)
  pass('A user-simulated disconnect before dispatch remained paused until explicit review')

  // Simulate process loss in the gap between a durable intent and the first execution.
  await start('normal')
  await waitStatus('dispatched')
  const crashId = await status().getAttribute('data-task-id')
  await openBrowser(shortcut)
  await waitStatus('interrupted_needs_review')
  assert.equal(await status().getAttribute('data-task-id'), crashId)
  const afterCrash = await countsInView()
  assert.deepEqual(afterCrash, { dispatch: 1, artifacts: 0, receipts: 0, handoffs: 0 })
  await unchangedWhileIdle(afterCrash)
  await button('中止任务').click()
  await waitStatus('aborted')
  pass('Closing the browser while a dispatch was in flight preserved the intent and prohibited duplicate execution',
    { task_id: crashId, ...afterCrash })

  await button('查看任务 ' + id).click()
  await expect(page.getByRole('button', { name: /批准执行|核对后继续|开始三席接力|中止任务|模拟重复回执/ })).toHaveCount(0)
  await expect(select('Neon 模型与档位')).toHaveCount(0)
  assert.deepEqual((await downloadArchive()).bytes, good.bytes, 'Later tasks contaminated earlier records')
  pass('The archived original remained accessible and byte-identical after multiple later tasks')
  await openBrowser(shortcut, path.join(scratch, 'empty-room-profile'))
  await expect(select('Neon 模型与档位')).toHaveValue('')
  await checkImported(good, id)
  await expect(status()).toHaveCount(0)
  await expect(button('查看任务 ' + id)).toHaveCount(0)
  for (const [, seat] of route) await expect(select(seat + ' 模型与档位')).toHaveValue('')
  pass('A fresh profile opened the exported file read-only without local history, model selections or dispatch')
  return { 'completed-task.jsonl': good, 'recovered-task.jsonl': recovered, 'unknown-aborted-task.jsonl': terminal }
}

try {
  const archives = await verify()
  await writeEvidence(archives)
  console.log('PASS  offline browser acceptance complete; external requests 0')
} finally {
  await context?.close()
  if (originalTmp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = originalTmp
  await rm(scratch, { recursive: true, force: true })
}

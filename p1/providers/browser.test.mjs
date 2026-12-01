import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { expect } from 'playwright/test'
import { runScenario, scenarioNames } from './fixtures.mjs'

const entry = new URL('./index.html', import.meta.url)
const report = new URL('./README.md', import.meta.url)
const digest = data => createHash('sha256').update(data).digest('hex')
const local = new URL('./evidence/', import.meta.url)
async function localChrome() {
  if (process.env.AI_ROOM_CHROME_BIN) return process.env.AI_ROOM_CHROME_BIN
  if (process.platform !== 'darwin') return undefined
  const cache = path.join(homedir(), '.cache/puppeteer/chrome-headless-shell')
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  for (const dir of (await readdir(cache).catch(() => [])).sort().reverse()) {
    const bin = path.join(cache, dir, 'chrome-headless-shell-mac-' + arch, 'chrome-headless-shell')
    if (await access(bin).then(() => true, () => false)) return bin
  }
}

const builtHash = digest(await readFile(entry))
const fixtureHash = digest(await readFile(new URL('./fixtures.mjs', import.meta.url)))
const executablePath = await localChrome()
const originalTmp = process.env.TMPDIR
const scratch = await mkdtemp(path.join(tmpdir(), 'ai-room-preflight-'))
process.env.TMPDIR = scratch
let browser
try {
  browser = await chromium.launch({
    executablePath, timeout: 10000,
    args: ['--disable-background-networking', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND',
      ...(executablePath ? ['--single-process', '--no-zygote', '--disable-gpu'] : [])],
  })
  const ctx = await browser.newContext({ offline: true, serviceWorkers: 'block', viewport: { width: 1280, height: 860 } })
  const unexpected = []
  await ctx.route('**/*', route => {
    const url = route.request().url()
    if (url === entry.href || url === report.href || url.startsWith('data:')) return route.continue()
    unexpected.push(new URL(route.request().url()).protocol)
    return route.abort()
  })
  await ctx.routeWebSocket('**/*', socket => { unexpected.push('websocket'); socket.close() })
  const page = await ctx.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  await page.goto(entry.href)
  const supplier = page.getByRole('combobox', { name: '供应商' })
  const scenario = page.getByRole('combobox', { name: '验收剧本' })
  const button = page.getByRole('button', { name: '运行离线检查' })
  await expect(scenario).toHaveValue('current')
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'blocked')

  const expected = {
    current: ['blocked', 0], paid_credits: ['blocked', 0], explicit_selection_only: ['blocked', 0],
    premium_route: ['blocked', 0], turn_limits: ['blocked', 0],
    synthetic_ok: ['completed', 1], route_change: ['stopped', 1], retry: ['stopped', 1],
    quota: ['stopped', 1], cancel_confirmed: ['stopped', 1], disconnected: ['review', 1], reopen: ['review', 0],
  }
  for (const key of Object.keys(expected)) assert.ok(key in scenarioNames)
  const checks = []
  for (const [provider, label] of [['claude', 'Claude Code'], ['codex', 'Codex']]) {
    await supplier.selectOption(provider)
    for (const [key, scenarioLabel] of Object.entries(scenarioNames)) {
      await scenario.selectOption(key)
      await button.click()
      const sample = runScenario(provider, key)
      if (key in expected) assert.deepEqual([sample.status, sample.simulatedSends], expected[key])
      assert.equal(sample.realRequests, 0)
      await expect(page.getByRole('heading', { level: 2 })).toHaveText(label + ' · ' + scenarioLabel)
      await expect(page.locator('#status')).toHaveAttribute('data-state', sample.status)
      await expect(page.locator('#remote')).toHaveAttribute('data-outcome', sample.remote)
      await expect(page.locator('#reason')).toHaveText(sample.reason)
      await expect(page.locator('#sends')).toHaveText(String(sample.simulatedSends))
      await expect(page.locator('#real')).toHaveText('0')
      await expect(page.locator('#stopped')).toHaveText(sample.localStopped ? '是' : '否')
      await expect(page.locator('#scope')).toContainText(key === 'current' ? '当前放行判断' : '合成协议剧本')
      assert.deepEqual(await page.locator('#trace li').allTextContents(), sample.trace)
      assert.deepEqual(await page.locator('#missing li').allTextContents(), sample.missing)
      assert.equal(await page.locator('#reply').textContent(), sample.text)
      checks.push({ provider, scenario: key, status: sample.status, simulated_sends: sample.simulatedSends,
        real_requests: sample.realRequests, remote: sample.remote })
    }
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await expect(scenario).toHaveValue('current')
  await expect(page.locator('#sends')).toHaveText('0')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.getByRole('link', { name: '查看证据与实测条件' }).click()
  await expect(page).toHaveURL(report.href)
  await expect(page.locator('body')).toContainText('两家均阻断真实派发')
  assert.deepEqual(errors, [])
  assert.deepEqual(unexpected, [])
  assert.equal(digest(await readFile(entry)), builtHash)
  await mkdir(local, { recursive: true })
  await writeFile(new URL('browser.json', local), JSON.stringify({
    entry: 'p1/providers/index.html', entry_sha256: builtHash, fixture_sha256: fixtureHash,
    browser: await browser.version(), protocol: 'file:', offline: true, layout_widths: [1280, 390],
    external_requests: 0, browser_errors: 0, handoff_link_opened: true, scenarios_verified: checks.length, checks,
  }, null, 2) + '\n')
  console.log('PASS ' + checks.length + ' provider/scenario combinations through the standalone user entry; offline, zero external requests or browser errors')
} finally {
  await browser?.close()
  if (originalTmp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = originalTmp
  await rm(scratch, { recursive: true, force: true })
}

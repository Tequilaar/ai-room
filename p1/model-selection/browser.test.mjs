import assert from 'node:assert/strict'
import { access, mkdtemp, readdir, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect } from 'playwright/test'

// Open the same standalone file as Finder, using a disposable browser profile.
const entry = new URL('./review.html', import.meta.url)
await access(fileURLToPath(entry))
const shellCache = path.join(homedir(), '.cache/puppeteer/chrome-headless-shell')
async function localChrome() {
  if (process.env.AI_ROOM_CHROME_BIN) return process.env.AI_ROOM_CHROME_BIN
  if (process.platform !== 'darwin') return undefined
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  for (const build of (await readdir(shellCache).catch(() => [])).sort().reverse()) {
    const shell = path.join(shellCache, build, 'chrome-headless-shell-mac-' + arch, 'chrome-headless-shell')
    if (await access(shell).then(() => true, () => false)) return shell
  }
}

const executablePath = await localChrome()
const originalTmp = process.env.TMPDIR
const scratch = await mkdtemp(path.join(tmpdir(), 'ai-room-p1-browser-'))
process.env.TMPDIR = scratch
let browser
try {
  browser = await chromium.launch({
    executablePath, timeout: 10000,
    args: [
      '--disable-background-networking', '--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      ...(executablePath ? ['--single-process', '--no-zygote', '--disable-gpu'] : []),
    ],
  })
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 }, locale: 'zh-CN',
    reducedMotion: 'reduce', serviceWorkers: 'block', offline: true,
  })
  const outbound = []
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.protocol === 'file:' && url.href === entry.href) return route.continue()
    if (url.protocol === 'data:' || url.protocol === 'blob:') return route.continue()
    outbound.push(url.href)
    return route.abort()
  })
  await context.routeWebSocket('**/*', socket => {
    outbound.push(socket.url())
    socket.close()
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    // A CSP rejection may occur before a request is visible to the route handler.
    if (message.type() === 'error') errors.push(message.text())
  })
  page.setDefaultTimeout(5000)
  await page.goto(entry.href)
  await exercise(page)
  assert.deepEqual(errors, [], 'Browser errors or CSP violations')
  assert.deepEqual(outbound, [], 'An offline preview must not attempt any external request')
  console.log('PASS  standalone file completed offline; zero external requests and browser errors')
} finally {
  await browser?.close()
  if (originalTmp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = originalTmp
  await rm(scratch, { recursive: true, force: true })
}

async function exercise(page) {
  const field = name => page.getByRole('combobox', { name, exact: true })
  const model = field('模型与档位')
  const handoff = field('自动接力目标')
  const scenario = field('模拟场景')
  const message = page.getByRole('textbox', { name: '模拟消息' })
  const submit = page.getByRole('button', { name: '发送模拟消息' })
  const log = page.getByRole('log', { name: '模拟消息记录' })
  const seat = name => page.getByRole('button', { name: '选择席位 ' + name, exact: true }).click()
  const rows = log.locator('[data-status]')
  const accepted = log.locator('article[data-status="message"]')
  const rowFor = text => accepted.filter({ hasText: text })
  async function send(text) {
    await message.fill(text)
    await submit.click()
  }
  async function choices() {
    return model.locator('option').evaluateAll(options => options
      .filter(option => option.value && !option.disabled)
      .map(option => ({ value: option.value, label: option.textContent.trim() })))
  }
  async function expectRoute(row, agent, choice) {
    await expect(row).toHaveAttribute('data-agent', agent)
    await expect(row).toContainText(choice.label)
  }
  await expect(model).toBeVisible()
  await expect(model).toHaveValue('')
  await message.fill('模拟：首次选择之前')
  if (await submit.isEnabled()) await submit.click()
  await expect(accepted).toHaveCount(0)
  await expect(page.getByRole('status')).toContainText(/选.*模型|模型.*选/)
  console.log('PASS  first visit waits for an explicit selection')

  const neonChoices = await choices()
  const first = neonChoices.find(choice => choice.label === 'Gemini 4 Neon · High')
  const medium = neonChoices.find(choice => choice.label === 'Gemini 4 Neon · Medium')
  const second = neonChoices.find(choice => choice.label === 'Gemini 4 Hydrogen · High')
  assert(first && medium && second, 'Expected both a tier change and a distinct model choice')
  await model.selectOption(first.value)
  await expect(page.getByTestId('effective-selection')).toContainText(first.label)
  for (const text of ['模拟：第一次发送', '模拟：沿用当前选择']) {
    await send(text)
    await expectRoute(rowFor(text), 'neon', first)
  }
  await model.selectOption(medium.value)
  await expect(page.getByTestId('effective-selection')).toContainText(medium.label)
  await send('模拟：仅更改思考档位')
  await expectRoute(rowFor('模拟：仅更改思考档位'), 'neon', medium)
  await expectRoute(rowFor('模拟：沿用当前选择'), 'neon', first)
  console.log('PASS  changing only the tier preserves the model and earlier High messages')
  await model.selectOption(second.value)
  await expect(page.getByTestId('effective-selection')).toContainText(second.label)
  await send('模拟：改用另一模型')
  await expectRoute(rowFor('模拟：改用另一模型'), 'neon', second)
  await expectRoute(rowFor('模拟：第一次发送'), 'neon', first)
  await expectRoute(rowFor('模拟：仅更改思考档位'), 'neon', medium)
  console.log('PASS  repeat sends reuse the selection; switching preserves historical model and tier')

  await seat('Claude')
  await expect(model).toHaveValue('')
  const claude = (await choices())[0]
  assert(claude, 'Claude must offer a synthetic selection')
  await model.selectOption(claude.value)
  await seat('Neon')
  await expect(model).toHaveValue(second.value)
  await handoff.selectOption('claude')
  await expect(page.getByTestId('handoff-selection')).toContainText(claude.label)
  const beforeHandoff = await accepted.count()
  await send('模拟：交给已选择的席位')
  await expect(accepted).toHaveCount(beforeHandoff + 2)
  await expectRoute(accepted.nth(beforeHandoff), 'neon', second)
  await expectRoute(accepted.nth(beforeHandoff + 1), 'claude', claude)
  console.log('PASS  relay uses the receiving seat’s own selection')

  await seat('Neon')
  await handoff.selectOption('codex')
  const beforeMissing = await accepted.count()
  await send('模拟：接力到未选择的席位')
  await expect(accepted).toHaveCount(beforeMissing + 1)
  await expect(rows.last()).toContainText(/Codex/i)
  await expect(rows.last()).toContainText(/选/)
  await seat('Codex')
  await expect(model).toHaveValue('')
  const codex = (await choices())[0]
  await model.selectOption(codex.value)
  await expect(accepted).toHaveCount(beforeMissing + 1)
  console.log('PASS  a missing relay selection stops; choosing later never resends')

  await seat('Neon')
  await handoff.selectOption('')
  const beforeFailures = await accepted.count()
  for (const [value, reason] of [
    ['unavailable', /不可用/], ['unsupported', /不受?支持/],
    ['unsafe', /安全|确认|计费/], ['quota', /额度|配额/],
  ]) {
    await scenario.selectOption(value)
    await expect(model).toHaveValue(second.value)
    await message.fill('模拟：测试条件 ' + value)
    if (await submit.isEnabled()) await submit.click()
    await expect(page.getByRole('status')).toContainText(reason)
    await expect(accepted).toHaveCount(beforeFailures)
  }
  await scenario.selectOption('ready')
  await expect(accepted).toHaveCount(beforeFailures)
  console.log('PASS  unavailable, unsupported, unsafe and exhausted routes block without fallback or retry')

  await seat('Claude')
  await expect(model).toHaveValue(claude.value)
  await scenario.selectOption('unsafe')
  await seat('Neon')
  await handoff.selectOption('claude')
  await send('模拟：接力目标条件未确认')
  await expect(accepted).toHaveCount(beforeFailures + 1)
  await expect(rows.last()).toContainText(/Claude/i)
  await expect(rows.last()).toContainText(/安全|确认|计费/)
  console.log('PASS  relay rechecks the receiver’s own dispatch conditions')

  const history = await accepted.allTextContents()
  await page.reload()
  for (const [agent, choice] of [['Neon', second], ['Claude', claude], ['Codex', codex]]) {
    await seat(agent)
    await expect(model).toHaveValue(choice.value)
  }
  assert.deepEqual(await accepted.allTextContents(), history, 'Reload must neither replay nor restamp prior messages')
  console.log('PASS  reload restores all seat selections without dispatch or relabeling')

  const secondTab = await page.context().newPage()
  await secondTab.goto(entry.href)
  await expect(secondTab.getByRole('alert')).toContainText('另一页')
  await expect(secondTab.getByRole('button', { name: '发送模拟消息' })).toHaveCount(0)
  await secondTab.close()
  await expect(model).toHaveValue(codex.value)
  console.log('PASS  another tab cannot replace the active room’s explicit selections')
}

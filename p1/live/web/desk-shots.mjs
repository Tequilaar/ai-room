// Screenshots of the desktop-style parts of the page (changed files with diffs, attachments, a plan waiting,
// the room, files and tools panels, light and dark), from synthetic records. Never sends to a real provider.
// Usage: node web/desk-shots.mjs <output folder>
import { mkdtemp, mkdir, readFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { serveBrowserRoom } from '../host.mjs'
import { openRoom, rolePresets } from '../room.mjs'
import { openProfile } from '../profile.mjs'
import { createRelayFixture, fixtureSelections } from '../wire-test/relay-fixture.mjs'

process.env.AIROOM_OFFLINE = '1'
const out = process.argv[2] ?? '.'
const directory = await mkdtemp(join(tmpdir(), 'airoom-desk-shots-'))
const fixture = createRelayFixture()
const execute = fixture.providers.claude.execute
fixture.providers.claude.execute = async input => {
  if (input.access?.workspace && /改/.test(input.text)) {
    await mkdir(join(input.access.workspace, 'src'), { recursive: true })
    writeFileSync(join(input.access.workspace, 'src', 'login.js'), 'export function login(user, remember) {\n  return { user, remember: remember === true }\n}\n')
    writeFileSync(join(input.access.workspace, 'README.md'), '# 登录页\n\n- 记住我：勾选后 30 天内免登录\n')
  }
  return execute(input)
}
const profile = openProfile(directory, rolePresets)
const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers, profile })
const act = async cmd => room.dispatch({ ...cmd, revision: (await room.snapshot()).revision })
for (const [seat, choice] of Object.entries(fixtureSelections)) await act({ type: 'select', seat, ...choice })
const folder = join(directory, 'workspace')
await mkdir(folder, { recursive: true })
writeFileSync(join(folder, 'README.md'), '# 登录页\n')
await act({ type: 'access', seat: 'claude', level: 'write' })
await act({ type: 'ask', seat: 'claude', text: '把“记住我”改进登录逻辑，README 里写一句。' })
await room.whenIdle()
const picture = room.attachments.save('设计稿.webp', await readFile(fileURLToPath(new URL('./avatars/claude.webp', import.meta.url))))
await act({ type: 'ask', seat: 'codex', text: '看看这张设计稿，登录按钮的位置合适吗？', attachments: [{ id: picture.id }] })
await room.whenIdle()
await act({ type: 'ask', seat: 'neon', text: '下一步做注册页，先给我计划。', plan: true })
await room.whenIdle()
await act({ type: 'schedulesave', schedule: { id: 'morning', name: '早报', text: '今天有什么要做？', target: 'scene', kind: 'daily', time: '09:00', days: [1, 2, 3, 4, 5] } })
const server = await serveBrowserRoom(room, { profile })
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
try {
  for (const scheme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: scheme })
    const errors = []
    page.on('pageerror', error => errors.push(String(error)))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    await page.goto(server.entry)
    await page.locator('#mode[data-mode=protocol-fixture]').waitFor({ timeout: 8000 }).catch(error => { console.log('page errors:', errors); throw error })
    await page.waitForTimeout(500)
    await page.locator('.file-row button', { hasText: '对比' }).first().click()
    await page.waitForTimeout(400)
    await page.screenshot({ path: join(out, scheme + '-thread.png') })
    await page.locator('#thread').evaluate(node => { node.scrollTop = node.scrollHeight })
    await page.waitForTimeout(300)
    await page.screenshot({ path: join(out, scheme + '-bottom.png') })
    await page.locator('#tab-room').click()
    await page.screenshot({ path: join(out, scheme + '-room.png') })
    await page.locator('#tab-files').click()
    await page.waitForTimeout(300)
    await page.locator('#files-tree button', { hasText: 'README.md' }).click()
    await page.waitForTimeout(300)
    await page.screenshot({ path: join(out, scheme + '-files.png') })
    await page.locator('#tab-tools').click()
    await page.locator('#shell-command').fill('echo 你好 && ls')
    await page.locator('#shell-run').click()
    await page.waitForTimeout(1200)
    await page.screenshot({ path: join(out, scheme + '-tools.png') })
    await page.locator('#task-text').fill('@REA')
    await page.waitForTimeout(500)
    await page.screenshot({ path: join(out, scheme + '-mention.png') })
    if (errors.length) console.log(scheme, 'page errors:', errors)
    await page.close()
  }
} finally {
  await browser.close()
  await server.close()
}
console.log('saved to', out)

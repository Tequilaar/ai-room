// Screenshots of the room page with synthetic records, for checking the layout by eye.
// Usage: node web/screenshot.mjs <output folder>. Uses the protocol fixture; never sends to a real provider.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { serveBrowserRoom } from '../host.mjs'
import { openRoom, rolePresets } from '../room.mjs'
import { openProfile } from '../profile.mjs'
import { createRelayFixture, fixtureSelections } from '../wire-test/relay-fixture.mjs'

process.env.AIROOM_OFFLINE = '1'
const out = process.argv[2] ?? '.'
const directory = await mkdtemp(join(tmpdir(), 'airoom-shots-'))
const fixture = createRelayFixture()
fixture.providers.claude.route = async () => ({ text: '{"action":"single","seat":"codex","reason":"只需要核对"}' })
const profile = openProfile(directory, rolePresets)
const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers, profile })
const act = async cmd => room.dispatch({ ...cmd, revision: (await room.snapshot()).revision })
for (const [seat, choice] of Object.entries(fixtureSelections)) await act({ type: 'select', seat, ...choice })
await act({ type: 'say', text: '你们好，今天先把登录页的需求理一下。' })
await room.whenIdle()
await act({ type: 'start', text: '给登录页加一个“记住我”选项，并写清楚验收标准。' })
await room.whenIdle()
await act({ type: 'router', seat: 'claude', ...fixtureSelections.claude })
await act({ type: 'route', text: '帮我核对一下刚才的验收标准有没有遗漏。' })
while ((await room.snapshot()).routing) await new Promise(r => setTimeout(r, 10))
await room.whenIdle()
const server = await serveBrowserRoom(room, { profile })
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
try {
  for (const [name, width, height] of [['wide', 1440, 900], ['laptop', 1180, 760], ['narrow', 760, 1000]]) {
    const page = await browser.newPage({ viewport: { width, height }, locale: 'zh-CN' })
    await page.goto(server.entry)
    await page.locator('#mode[data-mode=protocol-fixture]').waitFor()
    await page.waitForTimeout(400)
    await page.screenshot({ path: join(out, name + '.png') })
    if (name === 'wide') {
      await page.locator('#tab-roles').click()
      await page.screenshot({ path: join(out, 'wide-roles.png') })
      await page.locator('#events li[data-kind=artifact]').first().click()
      await page.screenshot({ path: join(out, 'wide-detail.png') })
    }
    await page.close()
  }
} finally {
  await browser.close()
  await server.close()
  await rm(directory, { recursive: true, force: true })
}

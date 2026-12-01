import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { expect } from 'playwright/test'
import { scenarioNames, runScenario } from './policy.mjs'

const entry = new URL('./index.html', import.meta.url)
const policyFile = new URL('./policy.mjs', import.meta.url)
const docs = [
  'evidence/signature.json', 'evidence/cli-config.json', 'evidence/release.md',
  'evidence/policy-official.md', 'README.md',
]
const allowed = new Set([entry.href, ...docs.map(file => new URL(file,entry).href)])
const hash = data => createHash('sha256').update(data).digest('hex')
async function localChrome() {
  if (process.env.AI_ROOM_CHROME_BIN) return process.env.AI_ROOM_CHROME_BIN
  if (process.platform !== 'darwin') return undefined
  const cache = path.join(homedir(), '.cache/puppeteer/chrome-headless-shell')
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  for (const dir of (await readdir(cache).catch(() => [])).sort().reverse()) {
    const bin = path.join(cache,dir,'chrome-headless-shell-mac-'+arch,'chrome-headless-shell')
    if (await access(bin).then(()=>true,()=>false)) return bin
  }
}

const [built, policy] = await Promise.all([readFile(entry),readFile(policyFile)])
const executablePath = await localChrome()
const originalTmp = process.env.TMPDIR
const scratch = await mkdtemp(path.join(tmpdir(),'ai-room-claude-check-'))
process.env.TMPDIR = scratch
let browser
try {
  browser = await chromium.launch({
    executablePath, timeout:10000,
    args:['--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
      ...(executablePath ? ['--single-process','--no-zygote','--disable-gpu'] : [])],
  })
  const ctx = await browser.newContext({offline:true,serviceWorkers:'block',acceptDownloads:true,viewport:{width:1280,height:840}})
  const external=[],errors=[]
  await ctx.route('**/*',route=>{
    const url=route.request().url()
    if (allowed.has(url)||url.startsWith('data:')) return route.continue()
    external.push(new URL(url).protocol)
    return route.abort()
  })
  await ctx.routeWebSocket('**/*',socket=>{external.push('websocket');socket.close()})
  const page=await ctx.newPage()
  page.setDefaultTimeout(5000)
  page.on('pageerror',e=>errors.push(e.message))
  page.on('console',m=>{if(m.type()==='error') errors.push(m.text())})
  await page.goto(entry.href)
  const scenario=page.getByRole('combobox',{name:'验收剧本'})
  const run=page.getByRole('button',{name:'运行离线检查'})
  await expect(scenario).toHaveValue('current')
  const checks=[]
  for (const [key,label] of Object.entries(scenarioNames)) {
    await scenario.selectOption(key)
    await run.click()
    const result=runScenario(key)
    assert.equal(result.status,'blocked')
    assert.equal(result.realRequests,0)
    assert.equal(result.simulatedSends,0)
    if (key === 'exact_management') assert.equal(result.cliPolicy, 'client_only')
    if (key === 'current') assert.notEqual(result.cliPolicy, 'client_only')
    await expect(page.getByRole('heading',{level:2,name:label,exact:true})).toBeVisible()
    await expect(page.locator('#status')).toHaveAttribute('data-state','blocked')
    await expect(page.locator('#policy')).toHaveAttribute('data-policy',result.cliPolicy)
    await expect(page.locator('#real')).toHaveText('0')
    await expect(page.locator('#sends')).toHaveText('0')
    await expect(page.locator('#reason')).toHaveText(result.reason)
    await expect(page.locator('#scope')).toContainText(key==='current' ? '当前放行判断' : '合成配置')
    await expect(page.locator('#binding')).toContainText([result.model,result.effort].join(' / '))
    assert.deepEqual(await page.locator('#trace li').allTextContents(),result.trace)
    assert.deepEqual(await page.locator('#blockers li').allTextContents(),result.blockers)
    const rows=page.locator('#checks li')
    await expect(rows).toHaveCount(result.checks.length)
    for (const [i,check] of result.checks.entries()) {
      await expect(rows.nth(i)).toHaveAttribute('data-check',check.id)
      await expect(rows.nth(i)).toContainText(check.label)
      await expect(rows.nth(i).locator('.flag')).toHaveAttribute('data-outcome',check.status)
      await expect(rows.nth(i).locator('small')).toHaveText(check.detail)
    }
    checks.push({scenario:key,cli_policy:result.cliPolicy,status:result.status,real_requests:0,simulated_sends:0})
  }
  await page.setViewportSize({width:390,height:844})
  await page.reload()
  await expect(scenario).toHaveValue('current')
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
  console.log('PASS '+checks.length+' scenarios through the standalone entry; reload returned to current evidence')
  const opened=[]
  for (const file of docs) {
    const url=new URL(file,entry)
    const bytes=await readFile(url)
    assert(bytes.length>0)
    const link=page.getByRole('navigation',{name:'证据文件'}).locator('a[href="./'+file+'"]')
    await expect(link).toBeVisible()
    const received = Promise.race([
      page.waitForEvent('download',{timeout:5000}).then(download=>({kind:'download',download})),
      page.waitForURL(url.href,{timeout:5000}).then(()=>({kind:'navigation'})),
    ])
    await link.click()
    const response=await received
    if (response.kind==='download') {
      assert.equal(hash(await readFile(await response.download.path())), hash(bytes))
      await response.download.delete()
    } else {
      const marker=bytes.toString('utf8').trim().split('\n').find(line=>line.trim().length>4).trim()
      assert((await page.locator('body').innerText()).includes(marker),'Document content did not match '+file)
      await page.goto(entry.href)
    }
    opened.push({file,sha256:hash(bytes),interaction:response.kind})
  }
  assert.deepEqual(external,[])
  assert.deepEqual(errors,[])
  assert.equal(hash(await readFile(entry)),hash(built))
  assert.equal(hash(await readFile(policyFile)),hash(policy))
  for (const artifact of opened) {
    assert.equal(hash(await readFile(new URL(artifact.file, entry))), artifact.sha256)
  }
  const evidence=new URL('./evidence/',entry)
  await mkdir(evidence,{recursive:true})
  await writeFile(new URL('browser.json',evidence),JSON.stringify({
    entry:'p1/claude-preflight/index.html',entry_sha256:hash(built),policy_sha256:hash(policy),
    browser:await browser.version(),protocol:'file:',offline:true,layout_widths:[1280,390],
    external_requests:0,browser_errors:0,scenarios_verified:checks.length,checks,evidence_links:opened,
  },null,2)+'\n')
  console.log('PASS '+checks.length+' scenarios, '+opened.length+' local evidence links, 0 external requests and browser errors')
} finally {
  await browser?.close()
  if (originalTmp===undefined) delete process.env.TMPDIR
  else process.env.TMPDIR=originalTmp
  await rm(scratch,{recursive:true,force:true})
}

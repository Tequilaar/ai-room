import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { expect } from 'playwright/test'

const shortcut = new URL('./review.html', import.meta.url)
const entry = shortcut
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const localPaths = new Set([shortcut.href, entry.href])
const checks = []
const errors = []
const unexpectedRequests = []
let page, context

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

async function openRoom(executablePath, profile) {
  await context?.close()
  context = await chromium.launchPersistentContext(profile, {
    executablePath, timeout: 10000, headless: true, locale: 'zh-CN',
    reducedMotion: 'reduce', offline: true, serviceWorkers: 'block',
    env: { HOME: path.dirname(profile), TMPDIR: path.dirname(profile), PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    viewport: { width: 1440, height: 900 },
    args: [
      '--disable-background-networking', '--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      ...(executablePath ? ['--single-process', '--no-zygote', '--disable-gpu'] : []),
    ],
  })
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (localPaths.has(url.href) || ['blob:', 'data:'].includes(url.protocol)) return route.continue()
    unexpectedRequests.push(url.origin === 'null' ? url.protocol : url.origin)
    return route.abort()
  })
  await context.routeWebSocket('**/*', socket => {
    unexpectedRequests.push(new URL(socket.url()).origin)
    socket.close()
  })
  page = context.pages()[0] ?? await context.newPage()
  await fromFinder(page)
}

async function fromFinder(tab) {
  tab.setDefaultTimeout(5000)
  tab.on('pageerror', e => errors.push(e.message))
  tab.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await tab.goto(shortcut.href)
  await tab.waitForURL(entry.href)
}

function pass(name, detail = {}) {
  checks.push({ name, ...detail })
  console.log('PASS  ' + name)
}

const button = name => page.getByRole('button', { name, exact: true })
const select = name => page.getByRole('combobox', { name, exact: true })
const text = name => page.getByRole('textbox', { name, exact: true })
const cards = () => page.locator('article[data-task-id]')
const clickIn = (c, name) => c.getByRole('button', { name, exact: true }).click()
const condition = (c, value) => c.getByRole('combobox', { name: '模拟条件', exact: true }).selectOption(value)
const cardFor = original => cards().filter({ has: page.getByRole('heading', { name: original, exact: true }) })
const eventCount = () => page.getByTestId('events').locator('li').count()

async function setParent(choice) {
  await select('母对话模型与档位').selectOption(choice)
  await button('保存母对话选择').click()
}

async function createTask(scope, original, source, choice, parentTaskId = '', nativeProfile = '') {
  await select('任务类型').selectOption(scope)
  await text('任务内容').fill(original)
  if (scope === 'child') {
    const profiles = select('原生样本')
    if (await profiles.count()) await profiles.selectOption('')
    await select('分配来源').selectOption(source)
    if (await select('所属母任务').count()) await select('所属母任务').selectOption(parentTaskId)
    if (source === 'yan') await select('子任务模型与档位').selectOption(choice)
    if (nativeProfile) await profiles.selectOption(nativeProfile)
  }
  const count = await cards().count()
  await button('加入任务列表').click()
  await expect(cards()).toHaveCount(count + 1)
  const card = cardFor(original)
  await expect(card).toHaveCount(1)
  await expect(card).toHaveAttribute('data-scope', scope)
  if (nativeProfile) await expect(card).toHaveAttribute('data-native-profile', nativeProfile)
  return card
}

async function binding(card, source, choiceId) {
  await expect(card).toHaveAttribute('data-choice-id', choiceId)
  await expect(card).toHaveAttribute('data-source', source)
}

async function simCount() {
  const v = await page.getByTestId('simulated-sends').innerText()
  const matches = v.match(/\d+/g)
  assert.equal(matches?.length, 1, 'Expected one visible simulation dispatch count')
  return Number(matches[0])
}

async function send(card, scene, expectedDelta) {
  const before = await simCount()
  await condition(card, scene)
  await clickIn(card, '模拟发送')
  await expect.poll(simCount).toBe(before + expectedDelta)
}

async function openNativePanel(card) {
  const panel = card.getByTestId('native-assignment')
  if (!await panel.evaluate(el => el.open)) await panel.locator(':scope > summary').click()
  await expect(panel).toBeVisible()
  return panel
}

function displayedField(container, label) {
  return container.locator('dt').filter({ hasText: new RegExp('^' + label + '$') }).locator('+ dd')
}

function facts(panel, title) {
  return panel.locator('section.readout').filter({ has: page.getByRole('heading', { name: title, exact: true }) })
}

async function exerciseNative() {
  const owner = await createTask('parent', '离线协议：原生子代理分工。')
  const ownerId = await owner.getAttribute('data-task-id')
  assert(ownerId)
  let number = 0
  const records = []
  async function example(profile, scene, delta, status) {
    const original = '离线协议样本 ' + ++number + ' ' + profile + ' ' + scene
    const card = await createTask('child', original, 'parent', undefined, ownerId, profile)
    const panel = await openNativePanel(card)
    const selected = facts(panel, '原生选择')
    const tiedTo = facts(panel, '操作关联')
    const taskId = await card.getAttribute('data-task-id')
    const raw = await displayedField(selected, '模型原值').innerText()
    const target = await displayedField(selected, '目标完整型号').innerText()
    const effort = await displayedField(selected, '目标推理档位').innerText()
    const sessionId = await displayedField(tiedTo, '会话').innerText()
    const opId = await displayedField(tiedTo, '操作').innerText()
    const turnId = await displayedField(tiedTo, '轮次').innerText()
    const threadId = await displayedField(tiedTo, '线程').innerText()
    const upperModel = await displayedField(tiedTo, '上级选择完整型号').innerText()
    const upperEffort = await displayedField(tiedTo, '上级选择推理档位').innerText()
    const expectedUpper = profile.startsWith('claude_') ? ['claude-opus-5-5', 'medium']
      : profile.startsWith('codex_') ? ['fixture-codex-model-A', 'high'] : ['未知', '未知']
    assert.deepEqual([upperModel, upperEffort], expectedUpper)
    assert(raw && target && effort && opId && sessionId && turnId && threadId)
    await expect(displayedField(tiedTo, '子任务')).toHaveText(taskId)
    await expect(card).toHaveAttribute('data-parent-task-id', ownerId)
    await send(card, scene, delta)
    await expect(card).toHaveAttribute('data-status', status)
    await expect(card).toHaveAttribute('data-op-id', delta ? opId : '')
    const report = panel.getByTestId('native-receipt')
    const record = { profile, scene, upperModel, upperEffort, originalChoice: raw, target, effort, taskId, sessionId, threadId, turnId, opId, resultingStatus: status, simulatedDispatches: delta }
    if (status !== 'completed') record.stoppedBecause = await card.getByTestId('reason').innerText()
    records.push(record)
    return { card, panel, selected, report, record, original }
  }
  const corrected = await example('claude_alias', 'allowed_replacement', 0, 'blocked')
  await expect(corrected.card.getByTestId('reason')).toContainText(/替代|允许列表/)
  assert.equal(corrected.record.originalChoice, 'sonnet')
  assert.equal(corrected.record.target, 'claude-sonnet-4-6')
  await expect(displayedField(corrected.panel.getByTestId('native-handshake'), '报告完整型号')).not.toHaveText(corrected.record.target)
  const unresolved = await example('claude_alias', 'alias_only', 0, 'blocked')
  await expect(unresolved.card.getByTestId('reason')).toContainText(/别名|完整型号|具体型号/)
  await expect(displayedField(unresolved.panel.getByTestId('native-handshake'), '报告完整型号')).toHaveText('未知')
  const manual = await example('claude_definition', 'allowed_replacement', 0, 'blocked')
  await expect(manual.card).toHaveAttribute('data-source', 'yan')
  assert.equal(manual.record.originalChoice, 'claude-opus-5-5')
  assert.equal(manual.record.target, manual.record.originalChoice)
  await expect(displayedField(manual.selected, '指派来源')).toContainText('Yan')
  await expect(manual.card.getByTestId('reason')).toContainText('允许列表')
  await send(manual.card, 'unavailable', 0)
  await expect(manual.card).toHaveAttribute('data-status', 'blocked')
  await expect(manual.card.getByTestId('reason')).toContainText('不可用')
  await expect(displayedField(manual.selected, '目标完整型号')).toHaveText(manual.record.target)
  await expect(displayedField(manual.selected, '目标推理档位')).toHaveText(manual.record.effort)
  manual.record.secondCheck = { scene: 'unavailable', simulatedDispatches: 0, retainedModel: manual.record.target, retainedEffort: manual.record.effort }
  const sibling = await example('claude_definition', 'ready', 1, 'completed')
  assert.equal(sibling.record.originalChoice, sibling.record.target)
  await send(owner, 'ready', 1)
  await expect(owner).toHaveAttribute('data-status', 'completed')
  await expect(corrected.card).toHaveAttribute('data-status', 'blocked')
  await expect(corrected.card).toHaveAttribute('data-op-id', '')
  await expect(manual.card).toHaveAttribute('data-status', 'blocked')
  await expect(manual.card).toHaveAttribute('data-op-id', '')
  await expect(sibling.card).toHaveAttribute('data-status', 'completed')
  await expect(select('母对话模型与档位')).toHaveValue('opus-medium')
  pass('An allowed-list replacement or unresolved Claude family alias blocked its own child; the assigned parent and sibling still completed', { parent: ownerId, cases: records.slice() })

  const completedFirstGroup = records.length
  const alias = await example('claude_alias', 'summary_with_child', 1, 'completed')
  const packets = alias.report.locator('details')
  const aggregate = packets.filter({ hasText: '模型用量汇总' })
  await expect(aggregate).toHaveCount(1)
  await aggregate.locator('summary').click()
  const models = (await displayedField(facts(aggregate, '回执字段'), '汇总模型').innerText()).split('、')
  assert(models.includes(alias.record.target))
  assert(new Set(models).size > 1, 'Expected a genuine multi-model aggregate')
  alias.record.aggregateModels = models
  const result = packets.filter({ hasText: '子任务结果' })
  await result.locator('summary').click()
  await expect(displayedField(facts(result, '回执字段'), '报告型号')).toHaveText(alias.record.target)
  await expect(displayedField(facts(result, '回执字段'), '报告档位')).toHaveText(alias.record.effort)
  await expect(displayedField(facts(result, '回执所属操作'), '子任务')).toHaveText(alias.record.taskId)
  const summary = await example('claude_inherit', 'summary_only', 1, 'interrupted_needs_review')
  await expect(summary.report).toContainText(/只有汇总/)
  const foreign = await example('claude_alias', 'foreign_child_receipt', 1, 'interrupted_needs_review')
  await expect(foreign.report).toContainText(/其他会话|其他子任务|其他线程/)
  const otherResult = foreign.report.locator('details').filter({ hasText: '子任务结果' })
  await otherResult.locator('summary').click()
  await expect(displayedField(facts(otherResult, '回执所属操作'), '线程')).not.toHaveText(foreign.record.threadId)
  await expect(displayedField(facts(otherResult, '回执所属操作'), '轮次')).not.toHaveText(foreign.record.turnId)
  await expect(owner).toHaveAttribute('data-status', 'completed')
  await expect(select('母对话模型与档位')).toHaveValue('opus-medium')
  pass('A scoped result and aggregate can coexist; a summary or another child’s result alone cannot complete this child or change the parent', { cases: records.slice(completedFirstGroup) })

  const fork = await example('codex_fork', 'branch_only', 1, 'interrupted_needs_review')
  await expect(fork.report).toContainText(/分支.*缺少/)
  const forkScope = facts(fork.panel, '操作关联')
  await expect(displayedField(forkScope, '上级会话')).toHaveText(fork.record.sessionId)
  await expect(displayedField(forkScope, '分支来源线程')).not.toHaveText(fork.record.threadId)
  await expect(displayedField(fork.selected, '模型原值')).toHaveText('未显式给出')
  const codex = []
  for (const profile of ['codex_session', 'codex_agent_inherit', 'codex_subagent', 'codex_model_only', 'codex_turn']) {
    const sample = await example(profile, 'ready', 1, 'completed')
    const result = sample.report.locator('details').filter({ hasText: '子任务结果' })
    await result.locator('summary').click()
    const receiptBinding = facts(result, '回执所属操作')
    for (const [label, expected] of [['子任务', sample.record.taskId], ['会话', sample.record.sessionId], ['线程', sample.record.threadId], ['轮次', sample.record.turnId], ['操作', sample.record.opId]]) {
      await expect(displayedField(receiptBinding, label)).toHaveText(expected)
    }
    await expect(displayedField(facts(result, '回执字段'), '报告型号')).toHaveText(sample.record.target)
    await expect(displayedField(facts(result, '回执字段'), '报告档位')).toHaveText(sample.record.effort)
    if (profile === 'codex_agent_inherit') {
      await expect(displayedField(sample.selected, '模型原值')).toHaveText('未显式给出')
      await expect(displayedField(sample.selected, '推理档位原值')).toHaveText('未显式给出')
      assert.equal(sample.record.target, 'fixture-codex-model-A')
      assert.equal(sample.record.effort, 'high')
    } else if (profile === 'codex_model_only') {
      await expect(displayedField(sample.selected, '模型原值')).toHaveText(sample.record.target)
      await expect(displayedField(sample.selected, '推理档位原值')).toHaveText('未显式给出')
    } else {
      await expect(displayedField(sample.selected, '推理档位原值')).toHaveText(sample.record.effort)
      assert.equal(sample.record.target, 'fixture-codex-model-B')
      assert.equal(sample.record.effort, 'medium')
    }
    codex.push({...sample.record, kind: await displayedField(sample.selected, '选择种类').innerText()})
  }
  const missingEffort = await example('codex_model_only', 'unknown_effort', 0, 'blocked')
  await expect(displayedField(missingEffort.selected, '推理档位原值')).toHaveText('未显式给出')
  await expect(displayedField(missingEffort.panel.getByTestId('native-handshake'), '报告推理档位')).toHaveText('未知')
  pass('A Codex fork alone did not represent a subagent result; session, subagent and turn cases separately verified each receipt’s scope and choice', { fork: fork.record, cases: codex, missingEffectiveEffort: missingEffort.record })

  const tier = await example('agy_tier', 'ready', 0, 'blocked')
  const inherit = await example('agy_inherit', 'ready', 0, 'blocked')
  assert.equal(tier.record.originalChoice, 'pro')
  assert.equal(inherit.record.originalChoice, 'inherit')
  for (const stopped of [tier, inherit]) {
    assert.notEqual(stopped.record.originalChoice, stopped.record.target)
    await expect(stopped.card.getByTestId('reason')).toContainText(/完整型号|具体型号|档位/)
    await expect(displayedField(stopped.panel.getByTestId('native-handshake'), '报告完整型号')).toHaveText('未知')
    await expect(stopped.report).toContainText(/尚无.*回执包/)
  }
  const session = await example('agy_session', 'ready', 1, 'completed')
  assert.notEqual(session.record.sessionId, tier.record.sessionId)
  assert.notEqual(session.record.sessionId, inherit.record.sessionId)
  assert.match(session.record.target, /^fixture-/)
  const note = '离线跟进：请在已绑定的独立子会话内核对此结果。'
  const progress = '进度记录：此子会话的三个合成检查点已核对两个。'
  const notePanel = session.panel.getByTestId('native-notes')
  const before = await simCount()
  for (const body of [note, progress]) {
    await notePanel.getByRole('textbox', { name: '子会话跟进' }).fill(body)
    await notePanel.getByRole('button', { name: '记录跟进', exact: true }).click()
    await expect(notePanel.locator('li').filter({ hasText: body })).toHaveCount(1)
  }
  await expect(notePanel).toContainText(/当前进度.*完成/)
  await expect(tier.panel.getByTestId('native-notes')).not.toContainText(note)
  await expect(inherit.panel.getByTestId('native-notes')).not.toContainText(note)
  assert.equal(await simCount(), before)
  pass('Antigravity model tier or inheritance could not authenticate a concrete model; the independent session remained a simulated candidate with its own progress', { cases: [tier.record, inherit.record, session.record] })
  return { note, progress, original: session.original, sibling: tier.original, sessionId: session.record.sessionId }
}

async function exercise(reopen) {
  const parentPicker = select('母对话模型与档位')
  await expect(parentPicker).toHaveValue('')
  await expect(page.getByTestId('real-requests')).toHaveText('0')
  await text('任务内容').fill('离线样例：首次选择前无法派发。')
  await expect(button('加入任务列表')).toBeDisabled()
  await setParent('opus-high')
  const originalParent = '离线样例：母对话整理提纲。'
  const parent = await createTask('parent', originalParent)
  await binding(parent, 'yan', 'opus-high')
  const parentSnapshot = { model: await parent.getAttribute('data-model'), tier: await parent.getAttribute('data-tier') }
  assert.deepEqual(parentSnapshot, { model: 'claude-opus-5-5', tier: 'high' })
  const parentId = await parent.getAttribute('data-task-id')
  assert(parentId)

  const draftText = '离线样例：子任务整理两条要点。'
  const child = await createTask('child', draftText, 'parent', undefined, parentId)
  await binding(child, 'parent', 'sonnet-medium')
  await expect(child).toHaveAttribute('data-parent-task-id', parentId)
  await expect(child).toContainText('隶属母任务 ' + parentId)
  const lighter = { model: await child.getAttribute('data-model'), tier: await child.getAttribute('data-tier') }
  assert.deepEqual(lighter, { model: 'claude-sonnet-4-6', tier: 'medium' })
  await expect(child.getByTestId('preflight')).toContainText(lighter.model)
  await send(parent, 'ready', 1)
  await send(child, 'ready', 1)
  await expect(child).toHaveAttribute('data-status', 'completed')
  await expect(parent).toHaveAttribute('data-status', 'completed')
  await expect(parentPicker).toHaveValue('opus-high')
  await expect(child.getByTestId('receipt')).toContainText(lighter.model)
  await expect(child.getByTestId('receipt')).toContainText(lighter.tier)
  pass('Intentional parent assignment delivered different parent and child pairs and kept the parent choice', { parent: { taskId: parentId, ...parentSnapshot }, child: { parentTaskId: await child.getAttribute('data-parent-task-id'), taskId: await child.getAttribute('data-task-id'), ...lighter } })

  const audit = await createTask('child', '离线样例：子任务复核待验收草稿。', 'parent')
  await binding(audit, 'parent', 'opus-high')
  pass('The named review task received a different parent-planned assignment than the drafting task')

  const overrideText = '离线样例：保留 Yan 的审阅选择。'
  const override = await createTask('child', overrideText, 'parent')
  await binding(override, 'parent', 'opus-high')
  await override.locator('summary').filter({ hasText: '调整子任务分工' }).click()
  await override.getByRole('combobox', { name: '调整分配来源' }).selectOption('yan')
  await override.getByRole('combobox', { name: '调整模型与档位' }).selectOption('sonnet-high')
  await clickIn(override, '保存子任务分工')
  await binding(override, 'yan', 'sonnet-high')
  // Verify a later parent proposal cannot replace the existing Yan override.
  const details = override.locator('details').filter({ hasText: '调整子任务分工' })
  if (await details.count()) {
    if (!await details.evaluate(el => el.open)) await details.locator('summary').click()
    const source = details.getByRole('combobox', { name: '调整分配来源' })
    if (await source.isEnabled() && !await source.locator('option[value="parent"]').isDisabled()) {
      await source.selectOption('parent')
      await clickIn(override, '保存子任务分工')
    }
  }
  await binding(override, 'yan', 'sonnet-high')
  await send(override, 'ready', 1)
  await expect(override).toHaveAttribute('data-status', 'completed')
  pass('Yan explicitly overrode the child pair; the parent planner could not overwrite it')

  const inheritedText = '离线样例：继承已规划的母选择。'
  const inherited = await createTask('child', inheritedText, 'inherit')
  await binding(inherited, 'inherit', 'opus-high')
  await setParent('opus-medium')
  await binding(parent, 'yan', 'opus-high')
  await binding(inherited, 'inherit', 'opus-high')
  await binding(override, 'yan', 'sonnet-high')
  const next = await createTask('parent', '离线样例：改档后的新母消息。')
  await binding(next, 'yan', 'opus-medium')
  await send(inherited, 'ready', 1)
  await expect(inherited).toHaveAttribute('data-status', 'completed')
  pass('A parent tier change preserved completed operations and the child’s inherited plan; the next parent operation used the new tier')

  const stoppedParents = []
  for (const [stop, parentStatus] of [
    ['abort', 'aborted'], ['quota', 'blocked'], ['disconnect', 'interrupted_needs_review'],
  ]) {
    const owner = await createTask('parent', '离线父级限制：母任务 ' + stop)
    const ownerId = await owner.getAttribute('data-task-id')
    assert(ownerId)
    const waiting = await createTask('child', '离线父级限制：已关联草稿 ' + stop, 'parent', undefined, ownerId)
    await expect(waiting.getByRole('button', { name: '模拟发送', exact: true })).toBeEnabled()
    if (stop === 'abort') await clickIn(owner, '中止任务')
    else await send(owner, stop, stop === 'disconnect' ? 1 : 0)
    await expect(owner).toHaveAttribute('data-status', parentStatus)
    await expect(waiting.getByRole('button', { name: '模拟发送', exact: true })).toBeDisabled()
    await expect(waiting.getByTestId('reason')).toContainText('母任务')
    await expect(waiting).toHaveAttribute('data-op-id', '')
    await expect(waiting).toHaveAttribute('data-parent-task-id', ownerId)
    await binding(waiting, 'parent', 'sonnet-medium')
    const ownerPicker = select('所属母任务')
    await expect(ownerPicker).toHaveValue('unavailable')
    await expect(ownerPicker.locator('option[value="unavailable"]')).toBeDisabled()
    await expect(ownerPicker.locator('option').filter({ hasText: ownerId + ' · ' })).toHaveCount(0)
    await text('任务内容').fill('离线父级限制：新任务须重新指定归属 ' + stop)
    await expect(button('加入任务列表')).toBeDisabled()
    stoppedParents.push({ parentStatus, parentTaskId: ownerId, existingChild: await waiting.getAttribute('data-task-id') })
  }
  pass('Aborted, blocked and unresolved parents refused new children and stopped pending children in place', { parents: stoppedParents })

  const refused = [
    ['unknown_model', /缺少有效的具体型号/], ['unknown_effort', /缺少有效推理档位/],
    ['foreign_scope', /未关联本次操作/], ['unavailable', /所选型号不可用/],
    ['reroute', /其他型号/], ['downgrade', /推理档位已降低/],
    ['quota', /额度不足/], ['payment_unknown', /无法确认/], ['paid_credits', /扣除已有付费余额/],
  ]
  for (const [scene, reason] of refused) {
    const blocked = await createTask('child', '离线负例：' + scene, 'yan', 'sonnet-high')
    await send(blocked, scene, 0)
    await expect(blocked).toHaveAttribute('data-status', 'blocked')
    await expect(blocked.getByTestId('reason')).toContainText(reason)
    await expect(blocked.getByTestId('preflight')).toContainText(reason)
    await binding(blocked, 'yan', 'sonnet-high')
    assert.equal(await blocked.getAttribute('data-op-id'), '', 'Known pre-dispatch failure should not issue a dispatch')
  }
  pass('Known unsafe conditions blocked before dispatch, kept Yan’s selection and gave a reason', { scenarios: refused.map(([id]) => id), simulatedDispatches: 0 })

  const postDispatch = []
  for (const scene of ['post_reroute', 'post_downgrade', 'post_unknown']) {
    const drift = await createTask('child', '离线回执漂移：' + scene, 'yan', 'sonnet-high')
    await send(drift, scene, 1)
    await expect(drift).toHaveAttribute('data-status', 'interrupted_needs_review')
    await binding(drift, 'yan', 'sonnet-high')
    assert(await drift.getAttribute('data-op-id'), 'Late observation cannot erase the prior attempt')
    postDispatch.push({ scene, operation: await drift.getAttribute('data-op-id'), reason: await drift.getByTestId('reason').innerText() })
    await expect(drift.getByRole('button', { name: '模拟发送', exact: true })).toHaveCount(0)
  }
  pass('Reported model/tier drift and unknown tier after dispatch stopped the operation with its original selection and one retained attempt', { scenarios: postDispatch })

  const sessionOnly = await createTask('child', '离线协议：成功回执未重复报告档位。', 'yan', 'sonnet-high')
  await send(sessionOnly, 'ready_session_only', 1)
  await expect(sessionOnly).toHaveAttribute('data-status', 'completed')
  await expect(sessionOnly.getByTestId('preflight')).toContainText('high')
  const report = sessionOnly.getByTestId('receipt')
  for (const term of ['报告型号', '报告档位']) {
    await expect(displayedField(report, term)).toHaveText('未知')
  }
  const basis = sessionOnly.getByTestId('confirmation-basis')
  await expect(basis).toContainText(/发送前.*会话读数|会话.*读数/)
  pass('An operation-bound session check and matching successful result completed the task; missing receipt model and effort remained visibly unreported', { evidence: await basis.innerText() })

  const native = await exerciseNative()
  const sent = await simCount()
  const countBeforeDuplicate = await eventCount()
  const successfulReceipt = await override.getByTestId('receipt').innerText()
  await clickIn(override, '模拟重复回执')
  assert.equal(await simCount(), sent)
  assert.equal(await eventCount(), countBeforeDuplicate)
  await expect(override).toHaveAttribute('data-status', 'completed')
  const originalId = await override.getAttribute('data-op-id')
  assert(originalId)
  const unknownText = '离线断线：保留未知执行的消息原文。'
  const unknown = await createTask('child', unknownText, 'yan', 'sonnet-high')
  await send(unknown, 'disconnect', 1)
  const unknownId = await unknown.getAttribute('data-op-id')
  assert(unknownId && unknownId !== originalId)
  const beforeReopen = await simCount()
  const eventsBeforeReopen = await eventCount()
  await reopen()
  const prior = cardFor(overrideText)
  await expect(prior).toHaveAttribute('data-status', 'completed')
  await expect(prior).toHaveAttribute('data-op-id', originalId)
  await binding(prior, 'yan', 'sonnet-high')
  await expect(prior.getByTestId('receipt')).toHaveText(successfulReceipt, { useInnerText: true })
  await expect(cardFor(draftText)).toHaveAttribute('data-parent-task-id', parentId)
  const interrupted = cardFor(unknownText)
  await expect(interrupted).toHaveAttribute('data-status', 'interrupted_needs_review')
  await expect(interrupted).toHaveAttribute('data-op-id', unknownId)
  await binding(interrupted, 'yan', 'sonnet-high')
  await expect(interrupted.getByTestId('receipt')).toContainText('尚无回执')
  await expect(interrupted.getByRole('button', { name: '模拟发送', exact: true })).toHaveCount(0)
  await expect(select('母对话模型与档位')).toHaveValue('opus-medium')
  const restoredSession = await openNativePanel(cardFor(native.original))
  const restoredSibling = await openNativePanel(cardFor(native.sibling))
  await expect(displayedField(facts(restoredSession, '操作关联'), '会话')).toHaveText(native.sessionId)
  for (const body of [native.note, native.progress]) {
    await expect(restoredSession.getByTestId('native-notes').locator('li').filter({ hasText: body })).toHaveCount(1)
    await expect(restoredSibling.getByTestId('native-notes')).not.toContainText(body)
  }
  pass('Reopening preserved the Antigravity follow-up on only the addressed synthetic child and session')
  await page.clock.install()
  await page.clock.runFor(12000)
  assert.equal(await simCount(), beforeReopen, 'Reopening queued work or triggered an automatic resend')
  await clickIn(prior, '模拟重复回执')
  assert.equal(await simCount(), beforeReopen)
  assert.equal(await eventCount(), eventsBeforeReopen)
  await expect(page.getByTestId('real-requests')).toHaveText('0')
  pass('Reopening the browser process restored original inputs, completed receipts and the in-flight ID without re-execution or automatic resend', { retainedCompletedOperation: originalId, retainedUnknownOperation: unknownId, ledgerEventsRetained: eventsBeforeReopen, simulatedDispatches: beforeReopen })

  const other = await context.newPage()
  await fromFinder(other)
  await expect(other.getByRole('heading', { name: '分工记录已在另一页打开' })).toBeVisible()
  await expect(other.getByRole('button', { name: '加入任务列表', exact: true })).toHaveCount(0)
  await page.close()
  await other.getByRole('button', { name: '重新打开', exact: true }).click()
  page = other
  await expect(page.getByTestId('parent-choice')).toHaveAttribute('data-choice-id', 'opus-medium')
  await expect(cardFor(unknownText)).toHaveAttribute('data-op-id', unknownId)
  assert.equal(await eventCount(), eventsBeforeReopen)
  assert.equal(await simCount(), beforeReopen)
  await expect(page.getByTestId('real-requests')).toHaveText('0')
  pass('A second file tab was write-locked; explicitly reopening after closing the owner retained history without another dispatch')
}

async function run() {
  const previewHash = sha256(await readFile(entry))
  const shortcutHash = sha256(await readFile(shortcut))
  const executablePath = await localChrome()
  const savedTmp = process.env.TMPDIR
  const scratch = await mkdtemp(path.join(tmpdir(), 'airoom-claude-delegation-browser-'))
  const profile = path.join(scratch, 'offline-test-profile')
  process.env.TMPDIR = scratch
  try {
    const reopen = () => openRoom(executablePath, profile)
    await reopen()
    await exercise(reopen)
    assert.deepEqual(errors, [], 'Browser or Content Security Policy errors')
    assert.deepEqual(unexpectedRequests, [], 'Unexpected page request or WebSocket attempt')
    assert.equal(sha256(await readFile(entry)), previewHash, 'The built preview changed during the test')
    assert.equal(sha256(await readFile(shortcut)), shortcutHash, 'The Finder entry changed during the test')
    const evidence = {
      preview: 'p1/claude-delegation/review.html', preview_sha256: previewHash,
      shortcut: 'p1/claude-delegation/review.html', shortcut_sha256: shortcutHash,
      browser: context.browser()?.version() ?? await page.evaluate(() => navigator.userAgent),
      observed_utc: new Date().toISOString(), checks, passed: checks.length,
      unexpected_browser_requests: 0, browser_errors: 0, real_model_requests: 0,
    }
    await mkdir(new URL('./review-evidence/', import.meta.url), { recursive: true })
    await writeFile(new URL('./review-evidence/browser.json', import.meta.url), JSON.stringify(evidence, null, 2) + '\n')
  } finally {
    await context?.close()
    if (savedTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedTmp
    await rm(scratch, { recursive: true, force: true })
  }
}

await run()

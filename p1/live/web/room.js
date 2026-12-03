import { renderMarkdown } from './markdown.js'
import { initDesk } from './desk.js'
import { initBoard } from './board.js'

const seats = ['neon', 'claude', 'codex']
const defaultNames = { yan: 'Yan', neon: '基米氖', claude: 'Claude', codex: 'Codex', system: '系统' }
// Display names Yan chose for the seats (shared by every room); the built-in names are the fallback.
const nameOf = id => snapshot?.profile?.names?.[id] ?? defaultNames[id] ?? id
let pictureVersion = Date.now()
function avatar(seat, size = 28) {
  const img = elt('img', 'avatar')
  img.src = '/avatars/' + seat + '?v=' + pictureVersion
  img.alt = ''
  img.width = img.height = size
  img.dataset.seat = seat
  return img
}
function refreshAvatars() {
  for (const img of document.querySelectorAll('img.avatar[data-seat]')) img.src = '/avatars/' + img.dataset.seat + '?v=' + pictureVersion
}
const states = {
  ready: '就绪', running: '运行中', blocked: '已阻断', interrupted_needs_review: '结果待核对',
  completed: '已完成', aborted: '已中止', unavailable: '不可用', unverified: '尚未核实',
  fixture: '协议夹具', available: '可用'
}
const kinds = {
  original: '任务原文', note: '发言', message: '发言', select: '席位选择', selection: '席位选择',
  credits: '额度设置', auto: '主动发言设置', skipped: '本轮未参与', session: '会话', dispatch: '派发',
  queued: '排队', unqueued: '取消排队', notice: '房间提示', access: '权限设置', workspace: '工作文件夹', mentions: '互相点名设置', intent: '派发意图', receipt: '回执', artifact: '产物', handoff: '交接',
  blocked: '已阻断', interrupted: '中断', recovered: '恢复核对', resume: '核对后继续', pause: '暂停派发', abort: '中止',
  complete: '完成', completed: '完成', decision: '决定', task_started: '任务开始',
  roles: '分工设置', router: '分派设置', scene: '切换情景', routed: '自动分派', memory: '房间记忆', exported: '导出纪要', undone: '撤销改动',
  approval: '请求批准', approval_result: '批准结果', steered: '中途补充', handover: '额度转交', substituted: '换人接替', fallback: '转交设置', chair: '评审主席',
  folders: '文件夹', reverted: '撤销单个文件', revised: '改写', context: '上下文设置', summary: '房间摘要', schedules: '定时任务', scheduled: '定时发出',
  isolation: '改动隔离', worktree: 'worktree', preview: '预览设置', plan_dropped: '计划搁置',
  consensus: '商议', suggestmode: '预测设置', web: '联网设置', desktopmemory: '记忆设置', autoresume: '排队设置', triggers: '事件触发', triggered: '事件触发', verifymode: '验收设置', verified: '验收', requeued: '排队'
}
// Conversation records get a full body; the room's own bookkeeping is one line each.
const talk = new Set(['original', 'message', 'artifact', 'queued'])
const alerts = new Set(['blocked', 'interrupted', 'notice', 'routed', 'recovered', 'memory', 'exported', 'undone', 'approval', 'approval_result', 'steered', 'handover', 'substituted',
  'reverted', 'revised', 'summary', 'scheduled', 'worktree', 'plan_dropped', 'verified', 'triggered', 'consensus'])
const forcing = new Set()
const tabs = ['seats', 'roles', 'room', 'files', 'tools', 'detail']
const tabListeners = []
const reviewStages = { answer: '各自回答', judge: '匿名互评', chair: '主席汇总' }
const store = {
  get(key) { try { return localStorage.getItem(key) } catch { return null } },
  set(key, value) { try { localStorage.setItem(key, value) } catch { /* Storage is optional. */ } },
}
const closed = new Set(['completed', 'aborted'])
const active = new Set(['ready', 'running'])
const stopped = new Set(['blocked', 'interrupted_needs_review'])
const byId = id => document.getElementById(id)
const tokenStorage = 'ai-room:live:launch-token'
// The phone entry (served on the Tailscale address, marked on <html>): the token comes from pairing and is kept.
const remote = document.documentElement.dataset.remote === '1'
const deviceStorage = 'ai-room:device-token'
const reopen = remote ? '这台手机还没有配对，或者配对已经失效。' : '请用本机启动窗口给出的完整地址打开房间。'
let token = remote ? (() => { try { return localStorage.getItem(deviceStorage) } catch { return null } })() : readLaunchToken()
const creditNotes = {
  neon: '关：订阅额度用完就停。开：用完后继续用 AI Credits。',
  claude: '关：动用超额用量的回复不采用。开：照常采用（超额本身需在 Claude 账号里开启）。',
  codex: '关：额度用到 95% 就不再发送。开：继续发送，用完后扣 credits。',
}
const autoNote = '开：你在房间里发言时，这一席会看到并决定回应或略过。每次发言最多多用这一席一次额度。'
// What "may go online" means for each seat: its own client's search and page reading, nothing else.
const webNotes = {
  neon: '开：可以用 agy 自带的网页搜索和网页读取；不开浏览器。关：这些工具在执行前被拦下。',
  claude: '开：可以用 Claude Code 自带的 WebSearch 和 WebFetch（读网页时它会用自己的小模型做摘要）。关：不带这两个工具。',
  codex: '开：Codex 自带的网页搜索设为 live。关：在配置里关掉，发送前核对。命令始终不联网。',
}
const catalogRequested = new Set()
const accessLabels = { text: '只回文字', read: '可读工作文件夹', ask: '可读写，改动和命令先问我', write: '可读写工作文件夹' }
const askingSeats = ['neon', 'claude', 'codex']
// Seats that can bring Yan's memory from their own desktop app (the room checks this too).
const desktopMemorySeats = ['codex', 'claude']
const memoryNotes = {
  claude: '开：把这个房间所附文件夹在 Claude Code 里存的记忆（MEMORY.md 和同一文件夹里的记忆文件，只读）交给 Claude，每轮按最新的带上；没附文件夹或文件夹还没有记忆时没有可带的。另外两席会看到它的回复。',
  codex: '开：用你在 Codex 桌面端已有的记忆（只读，不生成新记忆，发送前核对）。每次开新会话会多带约一万多 token 的记忆摘要；另外两席会看到它的回复。',
}
const seatFields = new Map()
const rosterLines = new Map()
let snapshot = null
let desk = null
let board = null
let announcedReady = false
let lastBusyAt = 0
// The prediction Yan set aside (by its time), so it does not come back on the next refresh.
let droppedSuggestion = null
let editing = null
const sceneModes = { chat: '群聊 · 同时回', round: '群聊 · 依次回', relay: '接力', review: '评审', consensus: '商议 · 定稿后执行', route: '自动分派' }
let routerDirty = false
let inspectedSeq = null
let busy = false
let reading = false
let needRefresh = true
let poll = null

function readLaunchToken() {
  const fragment = new URLSearchParams(location.hash.slice(1))
  const supplied = fragment.get('room')
  if (supplied !== null) {
    history.replaceState(null, '', location.pathname + location.search)
    if (!/^[A-Za-z0-9_-]+$/.test(supplied)) {
      try { sessionStorage.removeItem(tokenStorage) } catch { /* Storage is optional. */ }
      return null
    }
    try { sessionStorage.setItem(tokenStorage, supplied) } catch { /* The current tab can still use the in-memory token. */ }
    return supplied
  }
  try { return sessionStorage.getItem(tokenStorage) } catch { return null }
}

function elt(tag, className = '', text = '') {
  const el = document.createElement(tag)
  if (className) el.className = className
  el.textContent = text
  return el
}

function notify(text) {
  const el = byId('notice')
  el.textContent = text
  el.hidden = !text
}

function choiceLabel(choice) {
  return choice ? choice.model + ' · ' + choice.effort : '尚未选择'
}

function shown(value) {
  if (value === undefined || value === null) return '未记录'
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

function fieldLabel(seat, field, title) {
  const label = elt('label', '', title)
  const input = elt('input')
  input.type = 'text'
  input.id = field + '-' + seat
  input.name = field
  input.required = true
  input.spellcheck = false
  input.autocomplete = 'off'
  input.disabled = true
  input.setAttribute('aria-label', nameOf(seat) + ' ' + title)
  label.append(input)
  return [label, input]
}

function showTab(name) {
  for (const tab of tabs) {
    byId('tab-' + tab).setAttribute('aria-selected', String(tab === name))
    byId('panel-' + tab).hidden = tab !== name
  }
  for (const listener of tabListeners) { try { listener(name) } catch { /* A panel that cannot load shows its own note. */ } }
}
const activeTab = () => tabs.find(tab => byId('tab-' + tab).getAttribute('aria-selected') === 'true')

// Authorised requests for everything that is not a room command: files, diffs, attachments, tools.
async function request(path, { method = 'GET', json, raw, type, as = 'json' } = {}) {
  if (!token) throw new Error(reopen)
  const response = await fetch(path, { method, credentials: 'omit', cache: 'no-store', redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, ...(json ? { 'Content-Type': 'application/json' } : type ? { 'Content-Type': type } : {}) },
    ...(json ? { body: JSON.stringify(json) } : raw ? { body: raw } : {}) })
  if (as === 'blob' && response.ok) return response.blob()
  return readResponse(response)
}

const roleName = seat => {
  const part = snapshot?.roles?.parts?.[seat]
  if (!part) return ''
  return snapshot.roles.order.includes(seat) ? part.split('：')[0] : '不在接力中'
}

function initSeats() {
  for (const seat of seats) {
    const row = elt('li')
    const button = elt('button', 'seat-row')
    button.type = 'button'
    button.dataset.seat = seat
    button.setAttribute('aria-label', nameOf(seat) + ' 席位设置')
    const line = elt('span', 'seat-line')
    const state = elt('span', 'seat-state', '…')
    const name = elt('b', '', nameOf(seat))
    line.append(avatar(seat, 30), name, state)
    const role = elt('span', 'seat-sub')
    const model = elt('span', 'seat-sub mono')
    const quota = elt('span', 'seat-sub')
    button.append(line, role, model, quota)
    button.addEventListener('click', () => {
      showTab('seats')
      byId('settings-' + seat).scrollIntoView({ block: 'start' })
    })
    row.append(button)
    byId('roster').append(row)
    rosterLines.set(seat, { state, role, model, quota, name })
  }
  for (const seat of seats) {
    const form = elt('form', 'seat-form')
    form.id = 'settings-' + seat
    form.dataset.seat = seat
    const heading = elt('h3')
    const headingName = elt('span', '', nameOf(seat))
    heading.append(avatar(seat, 40), headingName)
    // Name and picture: shared by every room, not part of any scene.
    const identity = elt('div', 'identity')
    const nameInput = elt('input')
    nameInput.id = 'name-' + seat
    nameInput.maxLength = 20
    nameInput.placeholder = defaultNames[seat]
    nameInput.setAttribute('aria-label', defaultNames[seat] + ' 的显示名')
    const nameSave = elt('button', 'small', '改名')
    nameSave.type = 'button'
    nameSave.id = 'name-save-' + seat
    nameSave.addEventListener('click', () => mutate({ type: 'name', seat, name: nameInput.value.trim() }, () => { nameInput.dataset.dirty = '' }))
    nameInput.addEventListener('input', () => { nameInput.dataset.dirty = '1'; updateButtons() })
    const file = elt('input')
    file.type = 'file'
    file.accept = 'image/png,image/jpeg,image/webp'
    file.id = 'picture-' + seat
    file.hidden = true
    file.addEventListener('change', () => { if (file.files?.[0]) uploadPicture(seat, file.files[0]); file.value = '' })
    const pick = elt('button', 'small', '换头像')
    pick.type = 'button'
    pick.id = 'picture-pick-' + seat
    pick.addEventListener('click', () => file.click())
    const reset = elt('button', 'small', '默认头像')
    reset.type = 'button'
    reset.id = 'picture-reset-' + seat
    reset.addEventListener('click', () => mutate({ type: 'picturereset', seat }, () => { pictureVersion = Date.now() }))
    identity.append(nameInput, nameSave, pick, reset, file)
    const selected = elt('small')
    selected.id = 'selected-' + seat
    const provider = elt('small', 'provider')
    provider.id = 'provider-' + seat
    const [modelLabel, model] = fieldLabel(seat, 'model-text', '完整型号')
    const [effortLabel, effort] = fieldLabel(seat, 'effort-text', '推理档位')
    // Lists from the official client's own model catalogue; the text fields are the fallback when it cannot be read.
    const modelPick = pickList(seat, 'model', '型号')
    const effortPick = pickList(seat, 'effort', '推理档位')
    modelLabel.append(modelPick)
    effortLabel.append(effortPick)
    const catalogLine = elt('div', 'seat-foot catalog-line')
    const catalogNote = elt('small')
    const reload = elt('button', 'small', '重新读取型号')
    reload.type = 'button'
    reload.id = 'catalog-' + seat
    reload.addEventListener('click', () => loadCatalog(seat, true))
    catalogLine.append(catalogNote, reload)
    const quota = elt('small', 'quota')
    quota.id = 'quota-' + seat
    const contextLine = elt('small', 'context-use')
    contextLine.id = 'context-' + seat
    const meter = elt('div', 'meter')
    const meterFill = elt('i')
    meter.append(meterFill)
    const save = elt('button', '', '保存选择')
    save.type = 'submit'
    save.id = 'save-' + seat
    save.disabled = true
    save.setAttribute('aria-label', '保存' + nameOf(seat) + '选择')
    const foot = elt('div', 'seat-foot')
    foot.append(effortLabel, save)
    const creditsLine = elt('label', 'check')
    const credits = elt('input')
    credits.type = 'checkbox'
    credits.id = 'credits-' + seat
    credits.disabled = true
    credits.setAttribute('aria-label', nameOf(seat) + ' 订阅额度用完后使用 credits')
    creditsLine.append(credits, elt('span', '', '订阅额度用完后使用 credits'))
    const creditsNote = elt('small', '', creditNotes[seat])
    const sessionLine = elt('div', 'seat-foot')
    const session = elt('small')
    session.id = 'session-' + seat
    const fresh = elt('button', 'small', '开新会话')
    fresh.type = 'button'
    fresh.id = 'fresh-' + seat
    fresh.disabled = true
    fresh.setAttribute('aria-label', '让' + nameOf(seat) + '下次开新会话')
    fresh.addEventListener('click', () => mutate({ type: 'reset', seat }))
    sessionLine.append(session, fresh)
    const accessLabel = elt('label', '', '能做什么')
    const accessPick = elt('select')
    accessPick.id = 'access-' + seat
    accessPick.disabled = true
    accessPick.setAttribute('aria-label', nameOf(seat) + ' 能做什么')
    accessPick.append(...Object.entries(accessLabels).filter(([value]) => value !== 'ask' || askingSeats.includes(seat)).map(([value, text]) => option(value, text)))
    accessPick.addEventListener('change', () => mutate({ type: 'access', seat, level: accessPick.value }))
    accessLabel.append(accessPick)
    // Web: the seat's own client searches and reads pages; commands stay offline either way.
    const webLine = elt('label', 'check')
    const webBox = elt('input')
    webBox.type = 'checkbox'
    webBox.id = 'web-' + seat
    webBox.disabled = true
    webBox.setAttribute('aria-label', nameOf(seat) + ' 可以联网查资料')
    webLine.append(webBox, elt('span', '', '可以联网查资料'))
    webBox.addEventListener('change', () => mutate({ type: 'web', seat, enabled: webBox.checked }))
    const webNote = elt('small', '', webNotes[seat])
    // Desktop memory: only for the seats whose client can bring it.
    const memoryLine = elt('label', 'check')
    const memoryBox = elt('input')
    memoryBox.type = 'checkbox'
    memoryBox.id = 'desktop-memory-' + seat
    memoryBox.disabled = true
    memoryBox.setAttribute('aria-label', nameOf(seat) + ' 带上桌面端记忆')
    memoryLine.append(memoryBox, elt('span', '', '带上桌面端记忆'))
    memoryBox.addEventListener('change', () => mutate({ type: 'desktopmemory', seat, enabled: memoryBox.checked }))
    const memoryNote = elt('small', '', memoryNotes[seat] ?? '')
    memoryLine.hidden = memoryNote.hidden = !desktopMemorySeats.includes(seat)
    const autoLine = elt('label', 'check')
    const autoBox = elt('input')
    autoBox.type = 'checkbox'
    autoBox.id = 'auto-' + seat
    autoBox.disabled = true
    autoBox.setAttribute('aria-label', nameOf(seat) + ' 群聊发言时主动参与')
    autoLine.append(autoBox, elt('span', '', '群聊发言时主动参与'))
    form.append(heading, identity, provider, selected, quota, contextLine, meter, modelLabel, foot, catalogLine, accessLabel, webLine, webNote, memoryLine, memoryNote, sessionLine, autoLine, elt('small', '', autoNote), creditsLine, creditsNote)
    byId('settings').append(form)
    // Who answers is now set by the scene; the old per-seat switch stays for the terminal only.
    autoLine.hidden = true
    autoLine.nextElementSibling && (autoLine.nextElementSibling.hidden = true)
    const fields = { model, effort, modelPick, effortPick, catalogNote, reload, quota, auto: autoBox, access: accessPick, web: webBox, desktopMemory: memoryBox, useList: false,
      headingName, nameInput, nameSave, pick, reset, contextLine, meter, meterFill,
      selected, provider, save, credits, session, fresh, dirty: false }
    autoBox.addEventListener('change', () => mutate({ type: 'auto', seat, enabled: autoBox.checked }))
    modelPick.addEventListener('change', () => fillEfforts(seat, modelPick.value, effortPick.value))
    seatFields.set(seat, fields)
    credits.addEventListener('change', () => mutate({ type: 'credits', seat, allow: credits.checked }))
    form.addEventListener('input', event => {
      if (event.target === credits || event.target === autoBox || event.target === webBox) return
      fields.dirty = true
      updateButtons()
    })
    form.addEventListener('submit', event => {
      event.preventDefault()
      const choice = chosen(fields)
      if (!choice.model || !choice.effort) return
      mutate({ type: 'select', seat, ...choice }, () => {
        fields.dirty = false
      })
    })
  }
}

function pickList(seat, field, title) {
  const select = elt('select')
  select.id = field + '-' + seat
  select.disabled = true
  select.setAttribute('aria-label', nameOf(seat) + ' ' + title)
  return select
}

function chosen(f) {
  return f.useList ? { model: f.modelPick.value, effort: f.effortPick.value } : { model: f.model.value.trim(), effort: f.effort.value.trim() }
}

function option(value, text) {
  const el = elt('option', '', text)
  el.value = value
  return el
}

// Fill the model list from the catalogue, keeping a saved choice visible even when the catalogue no longer offers it.
function fillModels(seat, current) {
  const f = seatFields.get(seat)
  const items = snapshot?.catalogs?.[seat]?.items ?? []
  const options = [option('', '选择型号')]
  if (current?.model && !items.some(item => item.model === current.model)) options.push(option(current.model, current.model + '（已保存，不在当前目录）'))
  for (const item of items) options.push(option(item.model, item.label === item.model ? item.model : item.label + ' · ' + item.model))
  f.modelPick.replaceChildren(...options)
  f.modelPick.value = current?.model ?? ''
  fillEfforts(seat, f.modelPick.value, current?.effort, true)
}

function fillEfforts(seat, model, preferred, quiet = false) {
  const f = seatFields.get(seat)
  const item = (snapshot?.catalogs?.[seat]?.items ?? []).find(entry => entry.model === model)
  const saved = snapshot?.selections?.[seat]
  const efforts = item?.efforts ?? (model && saved?.model === model ? [saved.effort] : [])
  f.effortPick.replaceChildren(...(efforts.length ? efforts.map(effort => option(effort, effort)) : [option('', '先选型号')]))
  const pick = [preferred, item?.defaultEffort, 'high', efforts[0]].find(effort => effort && efforts.includes(effort))
  f.effortPick.value = pick ?? ''
  if (!quiet) { f.dirty = true; updateButtons() }
}

async function loadCatalog(seat, refresh = false) {
  if (!token || !snapshot) return
  catalogRequested.add(seat)
  const f = seatFields.get(seat)
  f.catalogNote.textContent = '正在读取型号目录…'
  f.reload.disabled = true
  try {
    const response = await fetch('/api/room', {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ type: 'catalog', seat, refresh, revision: snapshot.revision })
    })
    const payload = await readResponse(response)
    validate(payload)
    if (!busy) apply(payload, true)
  } catch (error) {
    f.catalogNote.textContent = '型号目录：' + (error.message || '读取失败') + '（可手动输入）'
  } finally { updateButtons() }
}

function clock(at) {
  const date = at ? new Date(at) : null
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''
}

function quotaText(seat, data) {
  const reading = data.quotas?.[seat]
  if (!reading) return '额度：尚无读数，点名一次后显示'
  const used = Number(/(\d+)%/.exec(reading.quota)?.[1])
  const warn = seat === 'codex' && !data.credits?.codex && used >= 85 ? '。到 95% 会在发送前停下，除非开启下方 credits' : ''
  return '额度：' + reading.quota + (reading.at ? '（' + clock(reading.at) + ' 读取）' : '') + warn
}

function updateButtons() {
  const locked = !snapshot || busy || needRefresh
  const task = snapshot?.task
  const hasOpenTask = Boolean(task && !closed.has(task.state))
  byId('refresh').disabled = !token || busy || reading
  const blank = !byId('task-text').value.trim()
  const recipient = byId('recipient').value
  const single = seats.includes(recipient)
  const working = Boolean(task && active.has(task.state))
  const halted = hasOpenTask && !working
  byId('recipient').disabled = locked
  // While a task runs, a new request waits in line; a stopped task is closed by the new request.
  const routing = Boolean(snapshot?.routing)
  if (recipient === 'scene') {
    const scene = snapshot?.scene
    const what = scene ? scene.name : '群聊'
    byId('start').textContent = working ? '排队：' + what : halted ? '发送 · ' + what + '（取代当前任务）' : '发送 · ' + what
  } else if (recipient === 'consensus') {
    byId('start').textContent = working ? '排队：开始商议' : halted ? '开始商议（取代当前任务）' : '开始商议'
  } else if (recipient === 'review') {
    byId('start').textContent = working ? '排队：开始评审' : halted ? '开始评审（取代当前任务）' : '开始评审'
  } else if (recipient === 'route') {
    byId('start').textContent = routing ? '正在分派上一条…' : '自动分派' + (working ? '（结果排队）' : halted ? '（取代当前任务）' : '')
  } else {
    const first = (snapshot?.roles?.order ?? seats)[0]
    const target = single ? '@' + nameOf(recipient) + ' 单席召请' : '@' + nameOf(first) + ' 开始接力'
    byId('start').textContent = working ? '排队：' + target : halted && !(task.state === 'blocked' && !task.opId && single && recipient !== task.seat)
      ? target + '（取代当前任务）' : target
  }
  byId('start').disabled = locked || blank || (!single && !['scene', 'relay', 'route', 'review', 'consensus'].includes(recipient)) ||
    ((recipient === 'route' || (recipient === 'scene' && snapshot?.scene?.mode === 'route')) && routing)
  byId('review-chair').disabled = locked
  for (const field of byId('scene-form').elements) field.disabled = locked
  for (const el of byId('scene-list').querySelectorAll('button')) el.disabled = locked
  byId('scene-new').disabled = locked || !snapshot?.profile
  for (const field of byId('router-form').elements) field.disabled = locked
  for (const f of seatFields.values()) {
    f.nameSave.disabled = locked || !snapshot?.profile || !f.nameInput.dataset.dirty
    f.pick.disabled = f.reset.disabled = locked || !snapshot?.profile
  }
  byId('export').disabled = byId('export-new').disabled = locked || !snapshot?.events?.length
  byId('memory-save').disabled = locked || !byId('memory-text').value.trim()
  for (const button of byId('memory-list').querySelectorAll('button')) button.disabled = locked
  byId('router-save').disabled = locked || !routerDirty
  byId('note').disabled = locked || blank
  const lives = snapshot?.lives?.length ? snapshot.lives : snapshot?.live ? [snapshot.live] : []
  byId('steer').hidden = !lives.length
  byId('steer').disabled = locked || blank || !lives.length
  if (lives.length === 1) byId('steer').textContent = lives[0].canSteer ? '中途补充给 ' + nameOf(lives[0].seat) : '补充给 ' + nameOf(lives[0].seat) + '（这一轮后发出）'
  else if (lives.length) byId('steer').textContent = '中途补充给正在回复的 ' + lives.length + ' 席'
  const autoSeats = seats.filter(seat => snapshot?.auto?.[seat])
  byId('note').textContent = !autoSeats.length || halted ? '只记录' : (working ? '发言（讨论排队）· ' : '发言 · ') + autoSeats.map(seat => nameOf(seat)).join('、') + ' 可回应'
  byId('next').hidden = hasOpenTask || !snapshot?.queue?.length
  byId('next').disabled = locked
  // A task keeps running in the room Yan leaves, so rooms can be switched and made at any time.
  byId('new-room-save').disabled = locked || !byId('new-room-name').value.trim()
  for (const button of byId('room-list').querySelectorAll('button')) button.disabled = locked || button.getAttribute('aria-current') === 'true'
  byId('room-select').disabled = locked
  byId('mentions').disabled = byId('fallback').disabled = locked
  desk?.lock(locked)
  board?.lock(locked)
  byId('attach').disabled = locked
  byId('plan-toggle').disabled = locked || Boolean(editingRef)
  for (const id of ['plan-approve', 'plan-drop', 'plan-revise']) byId(id).disabled = locked
  for (const stop of document.querySelectorAll('[id^=stop-]')) stop.disabled = locked
  if (editingRef) byId('start').textContent = '改写并重发'
  const canPause = Boolean(task && active.has(task.state))
  byId('pause').hidden = !canPause
  byId('pause').disabled = locked || !canPause
  byId('abort').hidden = !hasOpenTask
  byId('abort').disabled = locked || !hasOpenTask
  const canContinue = task?.state === 'blocked' ||
    (task?.state === 'interrupted_needs_review' && task.opId === null)
  byId('continue').hidden = !canContinue
  byId('continue').disabled = locked || !canContinue
  for (const [seat, f] of seatFields) {
    f.model.disabled = locked
    f.effort.disabled = locked
    f.modelPick.disabled = locked
    f.effortPick.disabled = locked
    f.auto.disabled = locked
    f.access.disabled = locked
    f.web.disabled = locked
    f.desktopMemory.disabled = locked || !desktopMemorySeats.includes(seat)
    f.reload.disabled = !token || !snapshot || f.catalogNote.textContent.startsWith('正在读取')
    f.credits.disabled = locked
    f.fresh.disabled = locked || snapshot?.sessions?.[seat]?.continues !== true
    const saved = snapshot?.selections[seat]
    const choice = chosen(f)
    f.save.disabled = locked || !choice.model || !choice.effort || (saved?.model === choice.model && saved?.effort === choice.effort)
  }
}

function showTask(task) {
  const status = byId('task-status')
  status.textContent = task ? (states[task.state] ?? task.state) : '待开始'
  status.dataset.state = task?.state ?? 'idle'
  status.dataset.tone = task && stopped.has(task.state) ? 'stopped' : 'normal'
  byId('task-detail').textContent = task ? [task.id, nameOf(task.seat)].filter(Boolean).join(' · ') : '当前没有任务。'
  const reason = byId('task-reason')
  reason.textContent = task?.reason || ''
  if (task?.state === 'interrupted_needs_review' && task.opId) {
    reason.textContent += (reason.textContent ? '\n' : '') + '提交结果待核对。保留现有记录，不自动重发。'
  }
  reason.hidden = !reason.textContent
}

function showRouting(data) {
  const box = byId('routing')
  const about = data.routing && data.events.find(event => event.event_id === data.routing.eventId)
  box.hidden = !data.routing
  box.textContent = data.routing ? '正在自动分派' + (about ? ' #' + about.seq : '') + '（' + nameOf(data.routing.seat) + ' 判断）' : ''
}

function renderInspector(event) {
  const target = byId('inspection-body')
  target.replaceChildren()
  if (!event) {
    target.append(elt('p', 'hint', '选择一条群聊记录查看原文与交接。'))
    return
  }
  const meta = elt('dl')
  for (const [label, value] of [['序号', event.seq], ['事件', kinds[event.kind] ?? event.kind], ['作者', nameOf(event.actor) ?? event.actor], ['席位', nameOf(event.seat) ?? event.seat], ['接收席位', nameOf(event.toSeat)], ['型号 / 档位', event.selection && choiceLabel(event.selection)], ['任务', event.taskId], ['操作', event.opId]]) {
    if (value !== null && value !== undefined) meta.append(elt('dt', '', label), elt('dd', 'mono', String(value)))
  }
  target.append(meta, elt('pre', 'raw', event.text ?? ''))
  for (const ref of new Set([...(event.refs ?? []), ...(event.handoff_refs ?? [])])) {
    const source = snapshot.events.find(e => e.event_id === ref)
    if (!source) continue
    const link = elt('button', 'small ref', '查看依据 #' + source.seq + ' · ' + (kinds[source.kind] ?? source.kind))
    link.type = 'button'
    link.addEventListener('click', () => {
      const row = byId('events').querySelector('[data-seq="' + source.seq + '"]')
      if (row) { row.click(); row.focus() }
    })
    target.append(link)
  }
  for (const attachment of event.attachments ?? []) {
    // Older replies also kept their own text as an attachment; it is the same as the body above.
    if (event.kind === 'artifact' && attachment.text === event.text) continue
    const attachmentPanel = elt('details')
    attachmentPanel.append(elt('summary', '', String(attachment.name ?? '附件')),
      elt('pre', 'raw', shown(attachment.text)))
    target.append(attachmentPanel)
  }
  const details = elt('details')
  details.append(elt('summary', '', '查看完整事件字段'), elt('pre', 'raw', shown(event)))
  target.append(details)
}

// The files a turn changed in the room's folders: each with its own diff and undo, and the whole turn's undo.
const openDiffs = new Set()
function filesBlock(event) {
  const changed = event.files?.changed ?? []
  if (!changed.length) return null
  const box = elt('div', 'files')
  const verbs = { A: '新建', M: '修改', D: '删除' }
  const undone = snapshot?.undone?.includes(event.event_id)
  const reverted = file => snapshot?.reverted?.includes(event.event_id + '\n' + (file.folder ?? event.files.workspace) + '\n' + file.path)
  const several = new Set(changed.map(file => file.folder ?? event.files.workspace)).size > 1
  const head = elt('div', 'files-head')
  head.append(elt('span', '', '这一轮改了 ' + changed.length + ' 个文件' + (undone ? '（已撤销）' : '')))
  if (!undone && changed.some(file => !reverted(file))) {
    const undo = elt('button', 'small undo', forcing.has(event.event_id) ? '仍然撤销' : '撤销整轮')
    undo.type = 'button'
    undo.dataset.ref = event.event_id
    undo.addEventListener('click', () => {
      const force = forcing.has(event.event_id)
      mutate({ type: 'undo', ref: event.event_id, force }, () => forcing.delete(event.event_id), true, message => {
        if (/仍然撤销/.test(message)) { forcing.add(event.event_id); undo.textContent = '仍然撤销'; return true }
        return false
      })
    })
    head.append(undo)
  }
  box.append(head)
  for (const file of changed) {
    const folder = file.folder ?? event.files.workspace
    const key = event.event_id + '|' + folder + '|' + file.path
    const row = elt('div', 'file-row' + (undone || reverted(file) ? ' reverted' : ''))
    const verb = elt('span', 'verb', verbs[file.status] ?? '改动')
    verb.dataset.s = file.status
    row.append(verb, elt('span', 'path', (several ? folder.split('/').pop() + '/' : '') + file.path))
    const diffBox = elt('div', 'diff')
    diffBox.hidden = !openDiffs.has(key)
    const show = elt('button', 'small', openDiffs.has(key) ? '收起' : '对比')
    show.type = 'button'
    const load = async () => {
      diffBox.replaceChildren(elt('div', 'd-meta', '正在读取改动…'))
      try {
        const result = await request('/api/diff?ref=' + encodeURIComponent(event.event_id) + '&folder=' + encodeURIComponent(folder) + '&path=' + encodeURIComponent(file.path))
        diffBox.replaceChildren(...(result.binary ? [elt('div', 'd-meta', '二进制文件，不显示内容对比。')] : result.diff.split('\n').filter((line, i, all) => line || i < all.length - 1).map(line =>
          elt('div', line.startsWith('@@') ? 'd-hunk' : /^(diff --git|index |--- |\+\+\+ |new file|deleted file)/.test(line) ? 'd-meta' : line.startsWith('+') ? 'd-add' : line.startsWith('-') ? 'd-del' : '', line || ' '))))
      } catch (error) { diffBox.replaceChildren(elt('div', 'd-meta', error.message)) }
    }
    show.addEventListener('click', () => {
      if (openDiffs.has(key)) { openDiffs.delete(key); diffBox.hidden = true; show.textContent = '对比'; return }
      openDiffs.add(key); diffBox.hidden = false; show.textContent = '收起'; load()
    })
    if (openDiffs.has(key)) queueMicrotask(load)
    row.append(show)
    if (!undone && !reverted(file)) {
      const forceKey = 'file|' + key
      const back = elt('button', 'small', forcing.has(forceKey) ? '仍然撤销' : '撤销')
      back.type = 'button'
      back.addEventListener('click', () => {
        const force = forcing.has(forceKey)
        mutate({ type: 'revert', ref: event.event_id, folder, path: file.path, force }, () => forcing.delete(forceKey), true, message => {
          if (/仍然撤销/.test(message)) { forcing.add(forceKey); back.textContent = '仍然撤销'; return true }
          return false
        })
      })
      row.append(back)
    } else row.append(elt('small', '', '已撤销'))
    box.append(row, diffBox)
  }
  return box
}

// Files attached to a message: pictures as thumbnails (fetched with the room's token), others by name.
const thumbs = new Map()
function attachmentsLine(event) {
  if (!event.attachments?.length || !['original', 'message'].includes(event.kind)) return null
  const line = elt('div', 'attachments-line')
  for (const item of event.attachments) {
    if (item.id && /^image\//.test(item.type)) {
      const img = elt('img')
      img.alt = item.name
      img.title = item.name
      const known = thumbs.get(item.id)
      if (known) img.src = known
      else request('/api/attachment?id=' + item.id, { as: 'blob' }).then(blob => { const url = URL.createObjectURL(blob); thumbs.set(item.id, url); img.src = url }).catch(() => { img.replaceWith(elt('span', 'attach-chip', item.name)) })
      img.addEventListener('click', () => { if (img.src) window.open(img.src, '_blank') })
      line.append(img)
    } else line.append(elt('span', 'attach-chip', (item.folder ? '@' + item.path : item.name)))
  }
  return line
}

// Replies and what Yan wrote are shown as Markdown; system notes stay plain text.
function eventBody(event) {
  if (event.kind === 'artifact' && event.passed) return elt('div', 'event-body passed', '（没有要补充的）')
  if (event.kind === 'original' && event.fromQueue) {
    const source = snapshot?.events.find(e => e.event_id === event.fromQueue)
    return elt('div', 'event-body plain', '见 #' + (source?.seq ?? '?') + (event.scope === 'round' ? '，开始一轮讨论。' : '。'))
  }
  // A request to check another seat's work is long and written by the room: one line, the rest folded away.
  const checks = event.kind === 'original' ? event.verifies : event.kind === 'queued' ? event.request?.verifies : null
  if (checks) {
    const target = snapshot?.events.find(e => e.kind === 'original' && e.taskId === checks)
    const body = elt('div', 'event-body plain', '请这一席验收 #' + (target?.seq ?? '?') + ' 完成的工作：只看证据、不动手改，最后给出“通过”或“不通过”。')
    const more = elt('details', 'activity')
    more.append(elt('summary', '', '发给它的全文'), elt('pre', 'verify-text', event.kind === 'queued' ? event.request.text : event.text))
    body.append(more)
    return body
  }
  if (['artifact', 'original', 'message', 'queued'].includes(event.kind)) {
    const body = elt('div', 'event-body md')
    body.append(renderMarkdown(document, event.kind === 'queued' ? event.request?.text ?? event.text : event.text ?? ''))
    // What the seat did in the room's folder: files read or changed, commands run.
    if (event.kind === 'artifact' && event.activity?.length) {
      const panel = elt('details', 'activity')
      panel.append(elt('summary', '', '动手记录（' + event.activity.length + ' 项）'))
      const list = elt('ul')
      for (const line of event.activity) list.append(elt('li', '', line))
      panel.append(list)
      body.append(panel)
    }
    const files = filesBlock(event)
    if (files) body.append(files)
    const attached = attachmentsLine(event)
    if (attached) body.append(attached)
    return body
  }
  return elt('div', 'event-body plain', event.text ?? '')
}

// A seat's guess at what Yan will say next: shown above an empty input box; Tab (or a click) puts it in the box.
const currentSuggestion = () => {
  const item = snapshot?.suggestion
  return item && item.at !== droppedSuggestion && !byId('task-text').value && !editingRef ? item : null
}
function showSuggestion() {
  const item = currentSuggestion()
  byId('suggestion').hidden = !item
  if (!item) return
  byId('suggestion-by').textContent = nameOf(item.seat) + ' 猜你要说'
  byId('suggestion-text').textContent = item.text
}
function takeSuggestion() {
  const item = currentSuggestion()
  if (!item) return false
  const draft = byId('task-text')
  draft.value = item.text
  droppedSuggestion = item.at
  draft.focus()
  draft.setSelectionRange(draft.value.length, draft.value.length)
  showSuggestion()
  updateButtons()
  return true
}
// The phone's room switcher (the left rail is not shown on a phone).
function fillRoomSelect(data) {
  const select = byId('room-select')
  const rooms = data.rooms?.list ?? []
  select.hidden = !remote || rooms.length < 2
  const label = room => room.name + (room.status?.busy ? ' · 进行中' : (room.status?.approvals || room.status?.plan) ? ' · 等你' : '')
  if ([...select.options].map(item => item.value + item.textContent).join() !== rooms.map(room => room.id + label(room)).join()) {
    select.replaceChildren(...rooms.map(room => option(room.id, label(room))))
  }
  select.value = data.roomId ?? ''
}
// Pairing this phone: the code from the Mac (or from the scanned address) for a token of its own.
function showPairing() {
  if (!remote) return
  byId('pair-screen').hidden = false
  const code = new URLSearchParams(location.hash.slice(1)).get('pair')
  if (code && /^\d{6}$/.test(code)) byId('pair-code').value = code
}
async function pairPhone(event) {
  event.preventDefault()
  const note = byId('pair-note')
  note.textContent = '正在配对…'
  byId('pair-go').disabled = true
  try {
    const response = await fetch('/api/pair', { method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: byId('pair-code').value.trim(), name: byId('pair-name').value.trim() }) })
    const answer = await response.json().catch(() => ({}))
    if (!response.ok || !answer.token) throw new Error(answer.error || '配对没有完成。')
    try { localStorage.setItem(deviceStorage, answer.token) } catch {}
    token = answer.token
    history.replaceState(null, '', location.pathname)
    byId('pair-screen').hidden = true
    note.textContent = ''
    refresh(true)
  } catch (error) { note.textContent = error.message } finally { byId('pair-go').disabled = false }
}
function showRooms(data) {
  const list = byId('room-list')
  const rooms = data.rooms?.list ?? []
  list.closest('.rail-block').hidden = !rooms.length
  list.replaceChildren(...rooms.map(room => {
    const item = elt('li')
    const button = elt('button', 'room-button', room.name)
    button.type = 'button'
    button.setAttribute('aria-current', String(room.id === data.rooms.current))
    button.addEventListener('click', () => mutate({ type: 'openroom', id: room.id }))
    // What goes on in a room Yan is not looking at: a task running, or something waiting for an answer.
    const status = room.status ?? {}
    const waits = (status.approvals ?? 0) + (status.plan ? 1 : 0) + (status.worktrees ?? 0) + (status.task && !status.busy ? 1 : 0)
    if (status.busy) { const mark = elt('span', 'room-mark', '进行中' + (status.queue ? ' +' + status.queue : '')); mark.dataset.tone = 'busy'; button.append(mark) }
    else if (waits) { const mark = elt('span', 'room-mark', '等你 ' + waits); mark.dataset.tone = 'wait'; button.append(mark) }
    else if (status.queue) button.append(elt('span', 'room-mark', '排队 ' + status.queue))
    item.append(button)
    return item
  }))
  fillRoomSelect(data)
  const here = rooms.find(room => room.id === (remote ? data.roomId : data.rooms?.current))
  byId('room-title').textContent = here ? here.name : 'AI Room'
  document.title = here ? here.name + ' · AI Room' : 'AI Room'
}

function showMemory(data) {
  const list = byId('memory-list')
  const items = data.memory ?? []
  list.replaceChildren(...(items.length ? items.map(item => {
    const row = elt('li')
    const text = elt('span', '', item.note)
    text.append(' ', elt('small', '', '（' + (nameOf(item.by) ?? item.by) + '，#' + item.seq + '）'))
    const drop = elt('button', 'small', '删除')
    drop.type = 'button'
    drop.setAttribute('aria-label', '删除记忆：' + item.note)
    drop.addEventListener('click', () => mutate({ type: 'forget', id: item.id }))
    row.append(text, drop)
    return row
  }) : [elt('li', 'hint', '还没有记忆。')]))
}

function showQueue(data) {
  const queue = data.queue ?? []
  const list = byId('queue')
  list.hidden = !queue.length
  list.replaceChildren(...queue.map((entry, i) => {
    const item = elt('li')
    const who = entry.request.type === 'ask' ? '@' + nameOf(entry.request.seat) : entry.request.type === 'round' ? '讨论'
      : entry.request.type === 'review' ? '评审 · ' + reviewStages[entry.request.stage] : '接力'
    const from = entry.mentionedBy ? '（' + nameOf(entry.mentionedBy.seat) + ' 点名）' : ''
    const cancel = elt('button', 'small', '取消')
    cancel.type = 'button'
    cancel.addEventListener('click', () => mutate({ type: 'unqueue', id: entry.id }))
    item.append(elt('span', '', (i + 1) + '. ' + who + from + '：' + (entry.request.verifies ? '验收另一席完成的工作' : entry.request.text.slice(0, 80))))
    if (i > 0) item.append(button('small', '排到最前', () => mutate({ type: 'queuefront', id: entry.id })))
    item.append(cancel)
    return item
  }))
}

// Steps a seat wants to take at the ask level, waiting for Yan.
function showApprovals(data) {
  const box = byId('approvals')
  const items = data.approvals ?? []
  box.hidden = !items.length
  box.replaceChildren(...items.map(item => {
    const row = elt('div', 'approval')
    row.dataset.seat = item.seat
    const what = elt('span', 'what')
    what.append(elt('b', '', nameOf(item.seat) + (item.kind === 'command' ? ' 想运行命令：' : ' 想改动文件：')), elt('code', '', item.summary))
    const allow = elt('button', 'small allow', '允许')
    const deny = elt('button', 'small', '拒绝')
    for (const [button, value] of [[allow, true], [deny, false]]) {
      button.type = 'button'
      button.dataset.id = item.id
      button.disabled = busy || needRefresh
      button.addEventListener('click', () => mutate({ type: 'approve', id: item.id, allow: value }))
    }
    row.append(elt('span', 'seat-dot'), what, deny, allow)
    return row
  }))
}

function showLive(data) {
  const box = byId('live')
  const lives = data.lives?.length ? data.lives : data.live ? [data.live] : []
  box.hidden = !lives.length
  box.replaceChildren(...lives.map(live => {
    const item = elt('div', 'live-item')
    item.dataset.actor = live.seat
    const head = elt('span', 'event-head')
    const stop = elt('button', 'small', '停止')
    stop.type = 'button'
    stop.id = 'stop-' + live.seat
    stop.title = '只停下 ' + nameOf(live.seat) + ' 的这一条回复'
    stop.disabled = busy || needRefresh
    stop.addEventListener('click', () => mutate({ type: 'stopseat', seat: live.seat }))
    head.append(avatar(live.seat, 18), elt('span', 'event-role', nameOf(live.seat)), elt('b', '', '正在回复'), stop)
    const body = elt('div', 'event-body md')
    if (live.text) body.append(renderMarkdown(document, live.text))
    else body.append(elt('span', 'hint', '等待第一段文字…'))
    item.append(head, body)
    return item
  }))
}

// A plan that is written and waiting for Yan.
function showPlan(data) {
  const plan = data.pendingPlan
  byId('plan-card').hidden = !plan
  if (plan) byId('plan-title').textContent = '#' + plan.seq + ' 的计划已写好（' + plan.plans.map(item => nameOf(item.seat)).join('、') + '）。批准后按计划动手。'
  for (const id of ['plan-approve', 'plan-drop', 'plan-revise']) byId(id).disabled = busy || needRefresh
}
// A deliberation that waits for Yan: a settled (or adopted) plan to approve, or one the seats could not agree on.
function showConsensus(data) {
  const item = data.pendingConsensus
  byId('consensus-card').hidden = !item
  if (!item) return
  const settled = item.state !== 'stalled'
  const author = item.plan ? nameOf(item.plan.seat) : ''
  byId('consensus-title').textContent = item.state === 'agreed'
    ? '#' + item.seq + ' 商议 ' + item.rounds + ' 轮后定稿：' + author + ' 执笔，' + item.agreeing.map(nameOf).join('、') + ' 同意。批准后才会动手。'
    : item.state === 'adopted' ? '#' + item.seq + ' 的方案由你采用（' + author + ' 的最新一版）。批准后才会动手。'
    : '#' + item.seq + ' 商议了 ' + item.rounds + ' 轮还没有一致' + (item.objecting.length ? '：' + item.objecting.map(nameOf).join('、') + ' 还有不同意见' : '') + '。'
  byId('consensus-plan-box').hidden = !item.plan
  if (item.plan && byId('consensus-plan').dataset.seq !== String(item.plan.seq)) {
    byId('consensus-plan').dataset.seq = String(item.plan.seq)
    byId('consensus-plan').replaceChildren(renderMarkdown(document, item.plan.text))
    byId('consensus-plan-head').textContent = '看方案（' + author + '，#' + item.plan.seq + '）'
    byId('consensus-seat').value = item.executor ?? ''
  }
  for (const option of byId('consensus-seat').options) if (option.value) option.textContent = nameOf(option.value)
  byId('consensus-seat-label').hidden = byId('consensus-go').hidden = !settled
  byId('consensus-adopt').hidden = settled || !item.plan
  byId('consensus-more').textContent = settled ? '提意见再商议' : '再商议 2 轮'
  byId('consensus-more').hidden = item.rounds >= item.limit
  byId('consensus-drop').textContent = settled ? '先不执行' : '放弃'
  for (const id of ['consensus-go', 'consensus-more', 'consensus-adopt', 'consensus-drop', 'consensus-seat']) byId(id).disabled = busy || needRefresh
}
function consensusAct(action) {
  const item = snapshot?.pendingConsensus
  if (!item) return
  const note = byId('consensus-note').value.trim()
  if (action === 'more' && item.state !== 'stalled' && !note) { notify('写一句你的意见，它们会带着这条意见再商议。'); byId('consensus-note').focus(); return }
  mutate({ type: 'consensusact', ref: item.ref, action, seat: action === 'execute' ? byId('consensus-seat').value : '', note: ['execute', 'more'].includes(action) ? note : '' },
    () => { byId('consensus-note').value = '' }, false, message => { notify(message); return true })
}
// Task worktrees waiting for Yan: merge into the current branch, keep the branch, or drop it.
function showWorktrees(data) {
  const box = byId('worktrees')
  box.replaceChildren(...(data.pendingWorktrees ?? []).map(tree => {
    const card = elt('div', 'tree-card')
    card.append(elt('span', '', '任务的改动在分支 ' + tree.branch + '（从 ' + (tree.baseBranch ?? tree.base.slice(0, 7)) + ' 开出），位置 ' + tree.path))
    const actions = elt('div', 'card-actions')
    actions.append(button('small', '丢弃', () => { if (confirm('丢弃这个任务在 ' + tree.branch + ' 上的全部改动？')) mutate({ type: 'worktree', task: tree.task, action: 'discard' }, null, true) }),
      button('small', '保留分支', () => mutate({ type: 'worktree', task: tree.task, action: 'keep' }, null, true)),
      button('small primary', '合并进 ' + (tree.baseBranch ?? '当前分支'), () => mutate({ type: 'worktree', task: tree.task, action: 'merge' }, null, true)))
    card.append(actions)
    return card
  }))
}

// Yan's own latest message, the one that can be rewritten and sent again.
const ownMessage = e => e.actor === 'yan' && (e.kind === 'message' || (e.kind === 'original' && !e.fromQueue && !e.fromMessage && !e.mentionedBy && !e.verifies && !e.fixes && !(e.scope === 'review' && e.stage !== 'answer')))
function renderEvents(events) {
  const list = byId('events')
  const last = events.at(-1)
  const latestOwn = events.findLast(ownMessage)
  const revisedTasks = new Set(events.filter(e => e.kind === 'original' && snapshot?.revised?.includes(e.event_id)).map(e => e.taskId))
  // Rounds of a deliberation: their replies are labelled by what they do (put a plan forward, agree, object).
  const consensusTasks = new Set(events.filter(e => e.kind === 'original' && e.consensus).map(e => e.taskId))
  const hasPlan = text => /^[\s>*#]*【方案】\s*\**\s*$/m.test(text ?? '')
  if (!events.some(event => event.seq === inspectedSeq)) inspectedSeq = last?.seq ?? null
  const rows = document.createDocumentFragment()
  for (const event of events) {
    const sys = !talk.has(event.kind)
    const gone = snapshot?.revised?.includes(event.event_id) || (event.kind === 'artifact' && revisedTasks.has(event.taskId))
    const item = elt('li', 'event-item' + (sys ? ' sys' : '') + (alerts.has(event.kind) ? ' alert' : '') + (gone ? ' revised' : ''))
    item.dataset.kind = event.kind
    item.dataset.actor = event.actor ?? event.seat ?? ''
    const action = elt('button', 'event')
    action.type = 'button'
    action.dataset.seq = event.seq
    action.dataset.kind = event.kind
    action.setAttribute('aria-pressed', String(inspectedSeq === event.seq))
    const head = elt('span', 'event-head')
    const label = event.kind === 'original' && event.scope === 'review' ? '评审 · ' + reviewStages[event.stage]
      : event.kind === 'original' && event.consensus ? '商议 · 第 ' + event.consensus.round + ' 轮（最多 ' + event.consensus.max + ' 轮）'
      : event.kind === 'queued' && event.request?.consensus ? '排队 · 商议第 ' + event.request.consensus.round + ' 轮'
      : event.kind === 'artifact' && consensusTasks.has(event.taskId) ? (hasPlan(event.text) ? '提出方案' : /^[\s>*#-]*\**\s*立场\s*[:：]\s*\**\s*同意/m.test(event.text) ? '同意' : '有修改意见')
      : event.kind === 'original' && event.fromConsensus ? '按定稿的方案执行 · ' + (event.scope === 'single' ? nameOf(event.seat) : '接力')
      : event.kind === 'original' && event.verifies ? '请 ' + nameOf(event.seat) + ' 验收'
      : event.kind === 'original' && event.fixes ? '交回 ' + nameOf(event.seat) + ' 修改'
      : event.kind === 'original' && event.fromQueue ? '开始排队的请求'
      : event.kind === 'original' && event.fromMessage ? '自动分派'
      : event.kind === 'original' && event.scope === 'chat' ? '群聊 · 同时回'
      : event.kind === 'original' && event.scope === 'round' ? (event.chat ? '群聊 · 依次回' : '群聊发言')
      : event.kind === 'original' && event.mentionedBy ? nameOf(event.mentionedBy.seat) + ' 点名 ' + nameOf(event.seat)
      : event.kind === 'original' && event.scope === 'single' ? '点名 ' + nameOf(event.seat)
      : event.kind === 'original' ? '接力 · ' + (event.order ?? seats).map(seat => nameOf(seat)).join(' → ')
      : event.kind === 'queued' ? '排队' + (event.request?.type === 'ask' ? ' · @' + nameOf(event.request.seat) : event.request?.type === 'round' ? ' · 讨论'
        : event.request?.type === 'review' ? ' · 评审' : ' · 接力')
      : event.kind === 'artifact' ? '回复' : kinds[event.kind] ?? event.kind
    const who = event.actor ?? event.seat
    head.append(elt('span', 'seq', '#' + event.seq), ...(!sys && seats.includes(who) ? [avatar(who, 20)] : []), elt('span', 'event-role', nameOf(who) ?? who ?? ''),
      elt('b', '', label), ...(event.via ? [elt('span', 'via', '来自 ' + event.via.device)] : []))
    if (sys) head.append(elt('span', 'event-text', event.text ?? ''))
    if (event.at) head.append(elt('span', 'event-time', clock(event.at)))
    action.append(head)
    item.append(action)
    if (!sys) item.append(eventBody(event))
    else if (event.files?.changed?.length) item.append(filesBlock(event))
    if (event === latestOwn && !gone) {
      const actions = elt('div', 'msg-actions')
      const edit = elt('button', 'small', '改写重发')
      edit.type = 'button'
      edit.id = 'revise-latest'
      edit.addEventListener('click', () => startEditing(event))
      actions.append(edit)
      item.append(actions)
    }
    rows.append(item)
  }
  list.replaceChildren(rows)
  byId('empty-events').hidden = events.length !== 0
  byId('empty-events').textContent = '此房间还没有记录。'
  byId('event-count').textContent = events.length + ' 条'
  renderInspector(events.find(event => event.seq === inspectedSeq))
}

function button(className, text, onClick) {
  const el = elt('button', className, text)
  el.type = 'button'
  el.addEventListener('click', onClick)
  return el
}

// Scenes: the list with their keys, the current one marked, and the editor.
function renderScenes(data) {
  const scenes = data.profile?.scenes ?? []
  const current = data.scene
  byId('scene-block').hidden = !data.profile
  const describe = scene => scene.name === sceneModes[scene.mode] ? scene.name : scene.name + '（' + sceneModes[scene.mode] + '）'
  byId('scene-current').textContent = current ? '当前：' + (current.key ? current.key.toUpperCase() + ' · ' : '') + describe(current) : ''
  byId('scene-list').replaceChildren(...scenes.map(scene => {
    const row = elt('li', 'scene-row' + (current?.id === scene.id ? ' current' : ''))
    row.dataset.id = scene.id
    const label = elt('span', 'scene-label', scene.name)
    if (scene.name !== sceneModes[scene.mode]) label.append(elt('small', '', sceneModes[scene.mode]))
    row.append(elt('kbd', '', scene.key ? scene.key.toUpperCase() : '·'), label,
      button('small use', '使用', () => mutate({ type: 'scene', id: scene.id })),
      button('small', '编辑', () => openEditor(scene)),
      button('small', '删除', () => mutate({ type: 'scenedelete', id: scene.id })))
    return row
  }))
  const pick = byId('combo-pick')
  const value = pick.value
  pick.replaceChildren(option('', '选一组填进上面'), ...(data.profile?.combos ?? []).map(combo => option(combo.id, combo.name)))
  pick.value = [...pick.options].some(item => item.value === value) ? value : ''
  for (const el of document.querySelectorAll('[data-name]')) el.textContent = nameOf(el.dataset.name)
}

function openEditor(scene) {
  editing = scene.id ?? ''
  byId('scene-form').hidden = false
  byId('scene-form-title').textContent = editing ? '编辑情景：' + scene.name : '新建情景'
  byId('scene-name').value = scene.name ?? ''
  byId('scene-key').value = scene.key ?? ''
  byId('scene-mode').value = scene.mode
  for (const seat of seats) {
    byId('scene-member-' + seat).checked = scene.members.includes(seat)
    byId('part-' + seat).value = scene.parts[seat] ?? ''
    byId('persona-' + seat).value = scene.personas?.[seat] ?? ''
    fillSceneModel(seat, scene.models?.[seat])
  }
  setOrder(scene.order)
  syncEditor()
  byId('scene-form-note').textContent = ''
  byId('scene-form').scrollIntoView({ block: 'nearest' })
  updateButtons()
}
function closeEditor() {
  editing = null
  byId('scene-form').hidden = true
  updateButtons()
}
function syncEditor() {
  const mode = byId('scene-mode').value
  byId('scene-order-line').hidden = mode !== 'relay'
  byId('scene-members-line').hidden = mode === 'relay' || mode === 'route'
}
function fillSceneModel(seat, choice) {
  const items = snapshot?.catalogs?.[seat]?.items ?? []
  const pick = byId('scene-model-' + seat)
  const options = [option('', '沿用当前选择')]
  if (choice?.model && !items.some(item => item.model === choice.model)) options.push(option(choice.model, choice.model))
  for (const item of items) options.push(option(item.model, item.label === item.model ? item.model : item.label + ' · ' + item.model))
  pick.replaceChildren(...options)
  pick.value = choice?.model ?? ''
  fillSceneEffort(seat, choice?.effort)
}
function fillSceneEffort(seat, preferred) {
  const model = byId('scene-model-' + seat).value
  const item = (snapshot?.catalogs?.[seat]?.items ?? []).find(entry => entry.model === model)
  const efforts = item?.efforts ?? (preferred ? [preferred] : [])
  const select = byId('scene-effort-' + seat)
  select.replaceChildren(...(model && efforts.length ? efforts.map(effort => option(effort, effort)) : [option('', '—')]))
  select.value = model ? [preferred, item?.defaultEffort, efforts[0]].find(effort => effort && efforts.includes(effort)) ?? '' : ''
}
function editorModels() {
  const models = {}
  for (const seat of seats) {
    const model = byId('scene-model-' + seat).value, effort = byId('scene-effort-' + seat).value
    if (model && effort) models[seat] = { model, effort }
  }
  return models
}
function readEditor() {
  const mode = byId('scene-mode').value
  const members = seats.filter(seat => byId('scene-member-' + seat).checked)
  const order = [1, 2, 3].map(i => byId('order-' + i).value).filter(Boolean)
  const parts = Object.fromEntries(seats.map(seat => [seat, byId('part-' + seat).value.replace(/\s+/g, ' ').trim() || '一起聊天']))
  const personas = Object.fromEntries(seats.map(seat => [seat, byId('persona-' + seat).value.trim()]).filter(([, text]) => text))
  const models = editorModels()
  const key = byId('scene-key').value.trim().toLowerCase()
  if (!byId('scene-name').value.trim()) return '请给情景起个名字。'
  if (key && !/^[0-9a-z]$/.test(key)) return '序号只能是一个数字或字母。'
  if (mode === 'relay' && (new Set(order).size !== order.length || order.length < 2)) return '接力顺序需要 2 到 3 个不同的席位。'
  if ((mode === 'chat' || mode === 'round') && !members.length) return '至少选一个参与的席位。'
  if (mode === 'review' && members.length < 2) return '评审至少要两个席位。'
  if (mode === 'consensus' && members.length < 2) return '商议至少要两个席位。'
  return { id: editing ?? '', key, name: byId('scene-name').value.trim(), mode,
    members: mode === 'relay' ? order : mode === 'route' ? seats : members, order: order.length >= 2 ? order : seats, parts, personas,
    models: Object.keys(models).length ? models : null }
}

function setOrder(order) {
  for (let i = 1; i <= 3; i++) {
    const select = byId('order-' + i)
    select.replaceChildren(...(i === 3 ? [option('', '—')] : []), ...seats.map(seat => option(seat, nameOf(seat))))
    select.value = order[i - 1] ?? ''
  }
}

function fillRouter(data, keep = false) {
  const router = data.router
  if (!router) return
  const seat = keep ? byId('router-seat').value : router.seat
  if (!keep) {
    byId('router-seat').value = router.seat
    byId('router-model').value = router.model
    byId('router-effort').value = router.effort
  }
  const items = data.catalogs?.[seat]?.items ?? []
  byId('router-models').replaceChildren(...items.map(item => option(item.model, item.label ?? item.model)))
  const model = items.find(item => item.model === byId('router-model').value)
  byId('router-efforts').replaceChildren(...(model?.efforts ?? []).map(effort => option(effort, effort)))
  const known = !items.length || Boolean(model)
  byId('router-note').textContent = '当前：' + nameOf(router.seat) + ' · ' + router.model + ' · ' + router.effort +
    (known ? '' : '。这个型号不在该席的目录里，分派时会被该席的检查拦下。')
}

function validate(data) {
  if (!data || !['local', 'protocol-fixture'].includes(data.mode) || !Number.isSafeInteger(data.revision) ||
      !Array.isArray(data.events) || !data.events.every(e => e && Number.isSafeInteger(e.seq) && typeof e.text === 'string') ||
      !data.providers || !data.selections || !seats.every(s =>
        data.providers[s] && Object.hasOwn(data.selections, s) &&
        (data.selections[s] === null || (typeof data.selections[s]?.model === 'string' && typeof data.selections[s]?.effort === 'string')))) {
    throw new Error('房间返回了无法识别的状态。')
  }
}

// An answer with only the newer records (eventsFrom) is joined to the ones this page has. False when they do
// not line up (another room, or this page is out of step); the caller then reads the room in full.
function withEarlier(data) {
  if (!data || data.eventsFrom === undefined) return true
  if (snapshot && data.roomId === snapshot.roomId && data.eventsFrom === snapshot.events.length && Array.isArray(data.events)) {
    data.events = snapshot.events.concat(data.events)
    delete data.eventsFrom
    return true
  }
  return false
}

function apply(data, force = false) {
  validate(data)
  // Another room was opened: its record and revision start over.
  if (snapshot && data.roomId !== snapshot.roomId) {
    snapshot = null
    inspectedSeq = null
    desk?.roomChanged()
    board?.roomChanged()
    stopEditing()
    for (const f of seatFields.values()) f.dirty = false
    routerDirty = false
  }
  const thread = byId('thread')
  const stick = !snapshot || thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80
  if (snapshot && data.revision < snapshot.revision) return
  const changed = !snapshot || snapshot.revision !== data.revision || force
  snapshot = data
  const simulated = data.mode === 'protocol-fixture'
  byId('mode').textContent = simulated ? '协议夹具 · 模拟接力' : '本机真实接入入口'
  byId('mode').dataset.mode = byId('mode-dot').dataset.mode = data.mode
  byId('mode-note').textContent = simulated ? '合成回执，不调用真实供应商' : '各席直接调用本机官方客户端，发送前逐席检查'
  for (const seat of seats) {
    const profile = data.providers[seat]
    const selection = data.selections[seat]
    const label = states[profile.state] ?? profile.state
    const f = seatFields.get(seat)
    const example = simulated && profile.facts?.source === 'protocol-fixture' ? profile.facts.selection : null
    f.model.placeholder = example?.model ? '夹具型号 ' + example.model : '输入完整型号'
    f.effort.placeholder = example?.effort ? '夹具档位 ' + example.effort : '输入档位'
    f.provider.textContent = [label, profile.reason || profile.code].filter(Boolean).join(' · ')
    f.provider.dataset.state = profile.state
    f.provider.dataset.code = profile.code ?? ''
    f.selected.textContent = '已保存 · ' + choiceLabel(selection)
    f.credits.checked = data.credits?.[seat] === true
    f.auto.checked = data.auto?.[seat] === true
    f.access.value = data.access?.[seat] ?? 'text'
    f.web.checked = data.web?.[seat] === true
    f.desktopMemory.checked = data.desktopMemory?.[seat] === true
    f.quota.textContent = quotaText(seat, data)
    const use = data.contextUse?.[seat]
    const kilo = n => n >= 1000 ? Math.round(n / 1000) + 'k' : String(n)
    f.contextLine.textContent = !use ? '上下文：下次开新会话' : use.used == null ? '上下文：接续中（这一席没报告用量）'
      : '上下文：' + kilo(use.used) + (use.window ? ' / ' + kilo(use.window) + '（' + Math.round(use.used / use.window * 100) + '%）' : ' tokens')
    f.meter.hidden = !use?.window
    if (use?.window) { f.meterFill.style.width = Math.min(100, use.used / use.window * 100) + '%'; f.meterFill.dataset.warn = String(use.used / use.window > 0.7) }
    f.quota.dataset.warn = String(f.quota.textContent.includes('95%'))
    const catalog = data.catalogs?.[seat]
    f.useList = Boolean(catalog?.items?.length)
    f.modelPick.hidden = f.effortPick.hidden = !f.useList
    // A hidden field must not be required, or the browser silently refuses to submit the form.
    f.model.hidden = f.effort.hidden = f.useList
    f.model.required = f.effort.required = !f.useList
    f.catalogNote.textContent = catalog?.error ? '型号目录：' + catalog.error + '（可手动输入）'
      : catalog ? '型号目录：' + catalog.items.length + ' 个，' + clock(catalog.at) + ' 读取' : '正在读取型号目录…'
    f.session.textContent = data.sessions?.[seat]?.continues ? '下次点名：接续上一轮会话，只补发未读发言' : '下次点名：开新会话，附上最近的房间记录'
    const roster = rosterLines.get(seat)
    roster.name.textContent = nameOf(seat)
    f.headingName.textContent = nameOf(seat)
    if (!f.nameInput.dataset.dirty) f.nameInput.value = data.profile?.names?.[seat] ?? ''
    roster.state.textContent = label ?? '状态未知'
    roster.state.dataset.state = profile.state
    roster.role.textContent = roleName(seat)
    roster.model.textContent = choiceLabel(selection)
    roster.quota.textContent = data.quotas?.[seat]?.quota ? '额度 ' + data.quotas[seat].quota : ''
    if (!f.dirty) {
      f.model.value = selection?.model ?? ''
      f.effort.value = selection?.effort ?? ''
      if (f.useList) fillModels(seat, selection)
    }
    if (!catalog && !catalogRequested.has(seat)) queueMicrotask(() => loadCatalog(seat))
  }
  showTask(data.task)
  showRouting(data)
  if (changed) renderEvents(data.events)
  showLive(data)
  showApprovals(data)
  if (stick) thread.scrollTop = thread.scrollHeight
  showRooms(data)
  showQueue(data)
  showMemory(data)
  showPlan(data)
  showConsensus(data)
  showWorktrees(data)
  desk?.render(data)
  board?.render(data)
  renderScenes(data)
  fillRouter(data, routerDirty)
  const order = data.roles?.order ?? seats
  byId('recipient').querySelector('option[value=relay]').textContent = '接力 · ' + order.map(seat => nameOf(seat)).join(' → ')
  byId('mentions').checked = data.mentions === true
  byId('fallback').checked = data.fallback === true
  byId('review-chair').value = data.chair ?? ''
  showSuggestion(data)
  // The first state is in: tell the app, which may hold a link to follow; follow one that came too early.
  if (!announcedReady) { announcedReady = true; window.webkit?.messageHandlers?.airoom?.postMessage({ type: 'ready' }) }
  if (pendingLink) setTimeout(() => followLink(pendingLink), 0)
  clearTimeout(poll)
  if (((data.task && active.has(data.task.state)) || data.routing || data.summarizing) && !document.hidden) {
    lastBusyAt = Date.now()
    poll = setTimeout(() => refresh(false), data.live ? 600 : 900)
  } else if (!document.hidden) {
    // Nothing runs here, but a room in the background may be busy, and a schedule or a trigger may start
    // something at any moment: look again now and then.
    const others = (data.rooms?.list ?? []).filter(room => room.id !== data.rooms.current)
    const elsewhere = others.some(room => room.status?.busy || room.status?.approvals)
    // Either end of phone access may change the room while the other is idle: both keep looking.
    const watching = remote || data.phone?.running || (data.schedules ?? []).some(item => item.enabled) || (data.triggers ?? []).some(item => item.enabled) || data.queue?.length ||
      others.some(room => room.status?.schedules || room.status?.triggers || room.status?.queue)
    // The room may still be starting what follows a finished task (a check by another seat, the next in line),
    // and a prediction arrives a moment after its reply: keep looking for a little while.
    if (data.working || Date.now() - lastBusyAt < 4000) poll = setTimeout(() => refresh(false), 700)
    else if (data.suggestionPending) poll = setTimeout(() => refresh(false), 1000)
    else if (elsewhere || watching) poll = setTimeout(() => refresh(false), elsewhere ? 2500 : 4000)
  }
}

async function readResponse(response) {
  if (response.status === 401) {
    token = null
    try { sessionStorage.removeItem(tokenStorage) } catch { /* Storage is optional. */ }
    if (remote) { try { localStorage.removeItem(deviceStorage) } catch {} showPairing() }
    throw new Error(reopen)
  }
  let payload
  try { payload = await response.json() } catch { throw new Error('未收到有效的房间回执。') }
  if (!response.ok || payload.error) {
    throw new Error(typeof payload.error === 'string' ? payload.error : '房间未接受操作。')
  }
  return payload
}

async function refresh(explicit) {
  if (!token) {
    needRefresh = true
    if (remote) { showPairing(); updateButtons(); return }
    byId('mode').textContent = '未连接'
    byId('empty-events').textContent = '尚未读取房间记录。'
    byId('task-status').textContent = '未连接'
    notify(reopen)
    updateButtons()
    return
  }
  if (reading || busy) return
  reading = true
  updateButtons()
  try {
    // Only the records after the ones this page already has; the rest of the room comes whole. When the newer
    // records do not line up with these (another room is open now), the room is read again in full.
    let payload = null
    for (const whole of [false, true]) {
      const known = snapshot && !whole ? '?since=' + snapshot.events.length + '&roomId=' + encodeURIComponent(snapshot.roomId ?? '') : ''
      const response = await fetch('/api/room' + known, { cache: 'no-store', credentials: 'omit', redirect: 'error',
        headers: { Authorization: 'Bearer ' + token } })
      payload = await readResponse(response)
      if (busy) return
      if (withEarlier(payload)) break
      payload = null
    }
    if (!payload) throw new Error('out of step')
    apply(payload)
    needRefresh = false
    if (explicit) notify('')
  } catch {
    if (!busy) {
      needRefresh = true
      clearTimeout(poll)
      notify(token ? '未能读取房间状态。请确认本机服务可用，再点“刷新状态”。' : reopen)
    }
  } finally {
    reading = false
    updateButtons()
  }
}

// Pictures go up as the raw image; the room answers with its new state.
async function uploadPicture(seat, file) {
  if (!token || !snapshot || busy) return
  if (file.size > 3 * 1024 * 1024) { notify('头像不能超过 3 MB。'); return }
  busy = true
  updateButtons()
  try {
    const response = await fetch('/api/avatar?seat=' + seat, { method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': file.type, Authorization: 'Bearer ' + token }, body: file })
    const payload = await readResponse(response)
    pictureVersion = Date.now()
    apply(payload, true)
    refreshAvatars()
    notify('')
  } catch (error) { notify(error.message || '头像没有上传成功。') }
  finally { busy = false; updateButtons() }
}

async function mutate(command, success, announce = false, refused) {
  if (!token || !snapshot || busy || needRefresh) return
  busy = true
  clearTimeout(poll)
  updateButtons()
  try {
    const response = await fetch('/api/room', {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ ...command, revision: snapshot.revision })
    })
    const payload = await readResponse(response)
    validate(payload)
    success?.()
    apply(payload, true)
    if (command.type === 'picturereset') refreshAvatars()
    notify(announce ? payload.events.at(-1)?.text ?? '' : '')
  } catch (error) {
    if (token && refused?.(error.message ?? '')) { notify(error.message); return }
    needRefresh = true
    notify(token ? (error.message || '未收到回执。') + ' 请先刷新并核对房间记录。本页不会自动重发。' : reopen)
  } finally {
    busy = false
    updateButtons()
  }
}

initSeats()
// The panels in desk.js share these with the conversation.
desk = initDesk({ byId, elt, option, button, mutate, request, notify, nameOf, store,
  get snapshot() { return snapshot }, locked: () => !snapshot || busy || needRefresh,
  activeTab, onTab: fn => tabListeners.push(fn), addAttachment, addReference, appendDraft, reveal })
board = initBoard({ byId, elt, option, button, mutate, notify, nameOf, store, get snapshot() { return snapshot }, locked: () => !snapshot || busy || needRefresh, reveal })
byId('refresh').addEventListener('click', () => refresh(true))
byId('task-text').addEventListener('input', () => { updateButtons(); showSuggestion() })
byId('consensus-go').addEventListener('click', () => consensusAct('execute'))
byId('consensus-more').addEventListener('click', () => consensusAct('more'))
byId('consensus-adopt').addEventListener('click', () => consensusAct('adopt'))
byId('consensus-drop').addEventListener('click', () => consensusAct('drop'))
byId('suggestion-text').addEventListener('click', takeSuggestion)
byId('suggestion-drop').addEventListener('click', () => { droppedSuggestion = snapshot?.suggestion?.at ?? null; showSuggestion() })
byId('recipient').addEventListener('change', () => {
  store.set('ai-room:recipient', byId('recipient').value)
  updateButtons()
})
{
  const saved = store.get('ai-room:recipient')
  if (saved && byId('recipient').querySelector('option[value="' + saved + '"]')) byId('recipient').value = saved
}
// Enter sends; Option+Enter (or Shift+Enter) starts a new line; Shift+Cmd+Enter only posts to the room.
// While an input method is composing (Chinese input), Enter belongs to it and sends nothing.
byId('task-text').addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return
  const draft = event.target
  // The @ list takes the arrows, Enter and Tab while it is open.
  if (mention.open && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key)) {
    event.preventDefault()
    if (event.key === 'Escape') closeMention()
    else if (event.key === 'ArrowDown') { mention.index = (mention.index + 1) % mention.items.length; renderMention() }
    else if (event.key === 'ArrowUp') { mention.index = (mention.index - 1 + mention.items.length) % mention.items.length; renderMention() }
    else chooseMention(mention.index)
    return
  }
  // Tab on an empty box takes the predicted next message.
  if (event.key === 'Tab' && !event.shiftKey && !event.metaKey && !event.altKey && !event.ctrlKey && takeSuggestion()) { event.preventDefault(); return }
  // Shift+Tab: plan first, as in the desktop agents.
  if (event.key === 'Tab' && event.shiftKey && !event.metaKey && !event.altKey) {
    event.preventDefault()
    byId('plan-toggle').checked = !byId('plan-toggle').checked
    return
  }
  if (event.key === 'Escape' && editingRef) { event.preventDefault(); stopEditing(); draft.value = ''; return }
  // ↑ at the very start brings back what Yan wrote before; ↓ goes forward again.
  const plain = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey
  if (plain && event.key === 'ArrowUp' && draft.selectionStart === 0 && draft.selectionEnd === 0) {
    const lines = pastLines()
    if (!lines.length) return
    event.preventDefault()
    if (historyAt < 0) { historyDraft = draft.value; historyAt = lines.length }
    historyAt = Math.max(0, historyAt - 1)
    draft.value = lines[historyAt]
    draft.setSelectionRange(0, 0)
    updateButtons()
    return
  }
  if (plain && event.key === 'ArrowDown' && historyAt >= 0 && draft.selectionStart === draft.value.length) {
    event.preventDefault()
    const lines = pastLines()
    historyAt++
    if (historyAt >= lines.length) { draft.value = historyDraft; historyAt = -1 }
    else draft.value = lines[historyAt]
    updateButtons()
    return
  }
  if (event.key !== 'Enter') return
  if (event.altKey || (event.shiftKey && !(event.metaKey || event.ctrlKey))) {
    event.preventDefault()
    draft.setRangeText('\n', draft.selectionStart, draft.selectionEnd, 'end')
    draft.dispatchEvent(new Event('input', { bubbles: true }))
    return
  }
  event.preventDefault()
  postText(event.shiftKey ? 'note' : 'start')
})
for (const tab of tabs) byId('tab-' + tab).addEventListener('click', () => showTab(tab))
byId('task-text').addEventListener('input', watchMention)
byId('task-text').addEventListener('blur', () => setTimeout(closeMention, 150))
byId('task-text').addEventListener('paste', event => {
  const files = [...(event.clipboardData?.files ?? [])]
  if (!files.length) return
  event.preventDefault()
  uploadFiles(files)
})
byId('attach').addEventListener('click', () => byId('attach-file').click())
byId('attach-file').addEventListener('change', () => { uploadFiles([...byId('attach-file').files]); byId('attach-file').value = '' })
{
  const composer = byId('start-form')
  composer.addEventListener('dragover', event => { if ([...(event.dataTransfer?.types ?? [])].includes('Files')) { event.preventDefault(); composer.classList.add('dropping') } })
  composer.addEventListener('dragleave', () => composer.classList.remove('dropping'))
  composer.addEventListener('drop', event => {
    composer.classList.remove('dropping')
    const files = [...(event.dataTransfer?.files ?? [])]
    if (!files.length) return
    event.preventDefault()
    uploadFiles(files)
  })
}
byId('editing-cancel').addEventListener('click', () => { stopEditing(); byId('task-text').value = ''; updateButtons() })
byId('mic').hidden = !window.webkit?.messageHandlers?.airoom
byId('mic').addEventListener('click', () => setDictation(!dictation.on))
// ⌃M: tap to start or stop; hold to talk and let go to stop.
document.addEventListener('keydown', event => {
  if (!nativeBridge || !event.ctrlKey || event.metaKey || event.altKey || event.code !== 'KeyM' || event.repeat) return
  event.preventDefault()
  dictation.held = Date.now()
  setDictation(!dictation.on)
})
document.addEventListener('keyup', event => {
  if (!nativeBridge || event.code !== 'KeyM' || !dictation.on || !dictation.held) return
  if (Date.now() - dictation.held > 400) setDictation(false)
  dictation.held = 0
})
byId('plan-approve').addEventListener('click', () => {
  const plan = snapshot?.pendingPlan
  if (plan) mutate({ type: 'approveplan', ref: plan.ref, note: byId('plan-note').value.trim() }, () => { byId('plan-note').value = '' })
})
byId('plan-drop').addEventListener('click', () => { const plan = snapshot?.pendingPlan; if (plan) mutate({ type: 'dropplan', ref: plan.ref }) })
byId('plan-revise').addEventListener('click', () => {
  byId('plan-toggle').checked = true
  const draft = byId('task-text')
  draft.value = draft.value || '计划要改一下：'
  draft.focus()
  updateButtons()
})
byId('compact').checked = store.get('ai-room:compact') === '1'
byId('thread').classList.toggle('compact', byId('compact').checked)
byId('compact').addEventListener('change', () => {
  byId('thread').classList.toggle('compact', byId('compact').checked)
  store.set('ai-room:compact', byId('compact').checked ? '1' : '0')
})
byId('steer').addEventListener('click', () => {
  const draft = byId('task-text')
  const original = draft.value
  if (!original.trim() || !snapshot?.live) return
  mutate({ type: 'steer', text: original }, () => { if (draft.value === original) draft.value = '' })
})
byId('export').addEventListener('click', () => mutate({ type: 'export', since: 'all' }, () => {}, true))
byId('export-new').addEventListener('click', () => mutate({ type: 'export', since: 'new' }, () => {}, true))
byId('memory-text').addEventListener('input', updateButtons)
byId('memory-form').addEventListener('submit', event => {
  event.preventDefault()
  const text = byId('memory-text').value.trim()
  if (text) mutate({ type: 'remember', text }, () => { byId('memory-text').value = '' })
})
byId('scene-new').addEventListener('click', () => {
  const base = snapshot?.scene
  if (base) openEditor({ ...base, id: '', key: '', name: base.name + ' 副本' })
})
byId('scene-cancel').addEventListener('click', closeEditor)
byId('scene-mode').addEventListener('change', syncEditor)
for (const seat of seats) byId('scene-model-' + seat).addEventListener('change', () => fillSceneEffort(seat))
byId('scene-form').addEventListener('submit', event => {
  event.preventDefault()
  const scene = readEditor()
  if (typeof scene === 'string') { byId('scene-form-note').textContent = scene; return }
  mutate({ type: 'scenesave', scene }, closeEditor, false, message => { byId('scene-form-note').textContent = message; return true })
})
byId('combo-pick').addEventListener('change', () => {
  const combo = snapshot?.profile?.combos?.find(item => item.id === byId('combo-pick').value)
  if (combo) for (const seat of seats) if (combo.models[seat]) fillSceneModel(seat, combo.models[seat])
})
byId('combo-save').addEventListener('click', () => {
  const name = byId('combo-name').value.trim()
  const models = editorModels()
  if (!name || !Object.keys(models).length) { byId('scene-form-note').textContent = '先在上面选好型号，再给这组起个名字。'; return }
  mutate({ type: 'combosave', combo: { id: '', name, models } }, () => { byId('combo-name').value = '' })
})
byId('combo-delete').addEventListener('click', () => {
  const id = byId('combo-pick').value
  if (id) mutate({ type: 'combodelete', id })
})
// ⌥⌘ + a scene's key switches to it. The key is read from the physical key, so ⌥ does not turn letters into symbols.
document.addEventListener('keydown', event => {
  if (!event.altKey || !event.metaKey || event.ctrlKey || event.shiftKey) return
  const key = /^Digit(\d)$/.exec(event.code)?.[1] ?? /^Key([A-Z])$/.exec(event.code)?.[1]?.toLowerCase()
  const scene = key && snapshot?.profile?.scenes?.find(item => item.key === key)
  if (!scene) return
  event.preventDefault()
  mutate({ type: 'scene', id: scene.id }, null, true)
})
byId('router-form').addEventListener('input', event => {
  routerDirty = true
  if (event.target === byId('router-seat') && snapshot) fillRouter(snapshot, true)
  updateButtons()
})
byId('router-form').addEventListener('submit', event => {
  event.preventDefault()
  const model = byId('router-model').value.trim(), effort = byId('router-effort').value.trim()
  if (!model || !effort) { byId('router-note').textContent = '请填写型号和档位。'; return }
  mutate({ type: 'router', seat: byId('router-seat').value, model, effort }, () => { routerDirty = false })
})
function postText(type) {
  const draft = byId('task-text')
  const original = draft.value
  if (byId(type).disabled) return
  const recipient = byId('recipient').value
  if (type === 'start' && !['scene', 'relay', 'route', 'review', 'consensus', ...seats].includes(recipient)) return
  const files = attached.map(item => item.id ? { id: item.id } : { folder: item.folder, path: item.path })
  const extra = { ...(files.length ? { attachments: files } : {}), ...(type === 'start' && byId('plan-toggle').checked ? { plan: true } : {}) }
  // Rewriting the latest message goes out the way the original did, whatever the recipient says now.
  const command = editingRef ? { type: 'revise', ref: editingRef, text: original, ...(files.length ? { attachments: files } : {}) }
    : type === 'start' && recipient === 'scene' ? { type: 'say', text: original, ...extra }
    : type === 'start' && seats.includes(recipient) ? { type: 'ask', seat: recipient, text: original, ...extra }
    : type === 'start' && recipient === 'review' ? { type: 'review', text: original, ...extra }
    : type === 'start' && recipient === 'consensus' ? { type: 'consensus', text: original, ...(files.length ? { attachments: files } : {}) }
    : type === 'start' && recipient === 'route' ? { type: 'route', text: original, ...extra }
    : type === 'start' ? { type, text: original, ...extra } : { type, text: original, ...(files.length ? { attachments: files } : {}) }
  mutate(command, () => {
    if (draft.value === original) draft.value = ''
    remembered.push(original)
    historyAt = -1
    clearAttachments()
    stopEditing()
  })
}

// ---- Composer: attachments, @ references, plan first, rewriting, earlier lines, voice ----
let attached = []
let editingRef = null
const remembered = []
let historyAt = -1, historyDraft = ''
function renderAttachments() {
  const list = byId('attach-list')
  list.replaceChildren(...attached.map((item, i) => {
    const chip = elt('span', 'attach-chip')
    if (item.url) { const img = elt('img'); img.src = item.url; img.alt = ''; chip.append(img) }
    chip.append(elt('span', '', item.folder ? '@' + item.path : item.name))
    const drop = elt('button', '', '×')
    drop.type = 'button'
    drop.setAttribute('aria-label', '去掉 ' + item.name)
    drop.addEventListener('click', () => { attached.splice(i, 1); renderAttachments() })
    chip.append(drop)
    return chip
  }))
  list.hidden = !attached.length
}
function addAttachment(meta, url) {
  if (attached.length >= 10) { notify('一条消息最多附 10 个文件。'); return }
  if (!attached.some(item => item.id && item.id === meta.id)) attached.push({ ...meta, ...(url ? { url } : {}) })
  renderAttachments()
}
function addReference(folder, path) {
  if (attached.length >= 10) { notify('一条消息最多附 10 个文件。'); return }
  if (!attached.some(item => item.folder === folder && item.path === path)) attached.push({ folder, path, name: path.split('/').pop() })
  renderAttachments()
  byId('task-text').focus()
}
function clearAttachments() { attached = []; renderAttachments() }
async function uploadFiles(files) {
  for (const file of files) {
    if (file.size > 20 * 1024 * 1024) { notify(file.name + ' 超过 20 MB，没有附上。'); continue }
    try {
      const meta = await request('/api/attachment?name=' + encodeURIComponent(file.name || 'image.png'), { method: 'POST', raw: file, type: file.type || 'application/octet-stream' })
      addAttachment(meta, /^image\//.test(file.type) ? URL.createObjectURL(file) : null)
    } catch (error) { notify('附件没有传上去：' + error.message) }
  }
}
function startEditing(event) {
  editingRef = event.event_id
  const draft = byId('task-text')
  draft.value = event.text
  byId('editing-bar').hidden = false
  byId('editing-text').textContent = '正在改写 #' + event.seq + '：发出后旧的作废，它引起的回复如果还在进行会停下，新的照原来的方式发出。'
  draft.focus()
  draft.setSelectionRange(draft.value.length, draft.value.length)
  updateButtons()
}
function stopEditing() {
  editingRef = null
  byId('editing-bar').hidden = true
  updateButtons()
}
function pastLines() {
  const own = (snapshot?.events ?? []).filter(ownMessage).map(e => e.text)
  return [...new Set([...own, ...remembered])]
}
function reveal(seq) {
  const row = byId('events').querySelector('[data-seq="' + seq + '"]')
  if (row) { row.click(); row.scrollIntoView({ block: 'center' }) }
}
function appendDraft(text) {
  const draft = byId('task-text')
  draft.value = (draft.value ? draft.value + '\n' : '') + text
  draft.dispatchEvent(new Event('input', { bubbles: true }))
  draft.focus()
}

// @ in the composer: seats first, then files in the room's folders.
const mention = { open: false, items: [], index: 0, start: 0, timer: null, query: '' }
function closeMention() { mention.open = false; byId('mention-pop').hidden = true }
function renderMention() {
  const pop = byId('mention-pop')
  pop.replaceChildren(...mention.items.map((item, i) => {
    const pick = elt('button')
    pick.type = 'button'
    pick.setAttribute('role', 'option')
    pick.setAttribute('aria-selected', String(i === mention.index))
    if (item.seat) pick.append(avatar(item.seat, 18), elt('span', '', nameOf(item.seat)), elt('small', '', '点名这一席'))
    else pick.append(elt('span', '', item.path), elt('small', '', item.folder.split('/').pop()))
    pick.addEventListener('mousedown', event => { event.preventDefault(); chooseMention(i) })
    return pick
  }))
  pop.hidden = !mention.items.length
  mention.open = mention.items.length > 0
}
function chooseMention(i) {
  const item = mention.items[i]
  const draft = byId('task-text')
  const before = draft.value.slice(0, mention.start), after = draft.value.slice(draft.selectionStart)
  if (item.seat) {
    draft.value = before + '@' + nameOf(item.seat) + ' ' + after
    draft.selectionStart = draft.selectionEnd = before.length + nameOf(item.seat).length + 2
  } else {
    draft.value = before + after
    draft.selectionStart = draft.selectionEnd = before.length
    addReference(item.folder, item.path)
  }
  closeMention()
  draft.dispatchEvent(new Event('input', { bubbles: true }))
}
function watchMention() {
  const draft = byId('task-text')
  const upto = draft.value.slice(0, draft.selectionStart)
  const match = /(^|\s)[@＠]([^\s@＠]{0,60})$/.exec(upto)
  if (!match) { closeMention(); return }
  mention.start = upto.length - match[2].length - 1
  mention.query = match[2]
  const q = match[2].toLowerCase()
  const seatsFound = seats.filter(seat => nameOf(seat).toLowerCase().startsWith(q) || seat.startsWith(q)).map(seat => ({ seat }))
  mention.items = seatsFound
  mention.index = 0
  renderMention()
  clearTimeout(mention.timer)
  mention.timer = setTimeout(async () => {
    try {
      const found = (await request('/api/find?q=' + encodeURIComponent(match[2]))).files
      if (mention.query !== match[2]) return
      mention.items = [...seatsFound, ...found.slice(0, 12)]
      renderMention()
    } catch { /* No folder to search: seats only. */ }
  }, 160)
}

// Voice input: the app's on-device recognizer writes into the composer; there is none in a plain browser.
const dictation = { on: false, base: '', at: 0, held: 0 }
const nativeBridge = window.webkit?.messageHandlers?.airoom ?? null
window.airoomNative = window.airoomNative ?? {}
// A link another app opened (airoom://room/<id>?show=waiting|board), handed over by the macOS app: go to that
// room, then to the board or to whatever waits for Yan there. It only moves the view.
let pendingLink = null
function followLink(link) {
  if (!link || typeof link.room !== 'string') return
  if (!snapshot || busy || needRefresh) { pendingLink = link; return }
  pendingLink = null
  const arrive = () => setTimeout(() => {
    if (link.show === 'board') board?.show(true)
    else {
      board?.show(false)
      byId('thread').scrollTop = byId('thread').scrollHeight
      if (link.show === 'waiting') (byId('approvals').hidden ? byId('thread') : byId('approvals')).scrollIntoView({ block: 'nearest' })
    }
    window.webkit?.messageHandlers?.airoom?.postMessage({ type: 'linkOpened' })
  }, 60)
  if (snapshot.roomId !== link.room && snapshot.rooms?.list?.some(room => room.id === link.room)) mutate({ type: 'openroom', id: link.room }, arrive)
  else arrive()
}
window.airoomNative.onOpenLink = followLink
window.airoomNative.onDictation = update => {
  const draft = byId('task-text')
  const note = byId('dictation')
  if (update?.error) { note.hidden = false; note.textContent = update.error; setDictation(false, true); return }
  if (update?.state === 'stopped') { setDictation(false, true); return }
  if (typeof update?.text === 'string') {
    draft.value = dictation.base.slice(0, dictation.at) + update.text + dictation.base.slice(dictation.at)
    draft.dispatchEvent(new Event('input', { bubbles: true }))
    note.hidden = false
    note.textContent = update.final ? '识别完成' : '正在听…（本机识别）'
  }
}
function setDictation(on, fromNative = false) {
  if (!nativeBridge) return
  const draft = byId('task-text')
  if (on && !dictation.on) {
    dictation.base = draft.value
    dictation.at = draft.selectionStart ?? draft.value.length
    nativeBridge.postMessage({ type: 'dictation', action: 'start', locale: 'zh-CN' })
  } else if (!on && dictation.on && !fromNative) nativeBridge.postMessage({ type: 'dictation', action: 'stop' })
  dictation.on = on
  byId('mic').dataset.on = String(on)
  byId('mic').textContent = on ? '停止语音' : '语音'
  if (on) { byId('dictation').hidden = false; byId('dictation').textContent = '正在听…（本机识别）' }
}
byId('start-form').addEventListener('submit', event => {
  event.preventDefault()
  postText('note')
})
byId('start').addEventListener('click', () => postText('start'))
byId('pause').addEventListener('click', () => mutate({ type: 'pause' }))
byId('next').addEventListener('click', () => mutate({ type: 'next' }))
byId('new-room-name').addEventListener('input', updateButtons)
byId('new-room').addEventListener('submit', event => {
  event.preventDefault()
  const name = byId('new-room-name').value.trim()
  if (name) mutate({ type: 'newroom', name }, () => { byId('new-room-name').value = '' })
})
byId('mentions').addEventListener('change', () => mutate({ type: 'mentions', enabled: byId('mentions').checked }))
byId('review-chair').addEventListener('change', () => mutate({ type: 'chair', seat: byId('review-chair').value }))
byId('fallback').addEventListener('change', () => mutate({ type: 'fallback', enabled: byId('fallback').checked }))
byId('abort').addEventListener('click', () => mutate({ type: 'abort' }))
byId('continue').addEventListener('click', () => mutate({ type: 'continue' }))
byId('events').addEventListener('click', action => {
  if (action.target.closest('a')) return
  // Buttons inside a record (diffs, undo, rewrite) do their own thing without opening the details.
  const pressed = action.target.closest('button')
  if (pressed && !pressed.dataset.seq) return
  if (action.target.closest('.diff, .attachments-line')) return
  const button = action.target.closest('li')?.querySelector('button[data-seq]')
  if (!button || !snapshot) return
  inspectedSeq = Number(button.dataset.seq)
  showTab('detail')
  for (const b of byId('events').querySelectorAll('button[data-seq]')) {
    b.setAttribute('aria-pressed', String(b === button))
  }
  renderInspector(snapshot.events.find(e => e.seq === inspectedSeq))
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(poll)
  else if (!needRefresh) refresh(false)
})
byId('pair-form').addEventListener('submit', pairPhone)
byId('room-select').addEventListener('change', () => mutate({ type: 'openroom', id: byId('room-select').value }))
if (remote) { document.title = 'AI Room · 手机'; byId('task-text').placeholder = '输入发言或任务原文' }
window.addEventListener('hashchange', () => {
  if (new URLSearchParams(location.hash.slice(1)).has('room')) location.reload()
})
refresh(false)

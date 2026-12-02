import { renderMarkdown } from './markdown.js'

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
  approval: '请求批准', approval_result: '批准结果', steered: '中途补充', handover: '额度转交', substituted: '换人接替', fallback: '转交设置', chair: '评审主席'
}
// Conversation records get a full body; the room's own bookkeeping is one line each.
const talk = new Set(['original', 'message', 'artifact', 'queued'])
const alerts = new Set(['blocked', 'interrupted', 'notice', 'routed', 'recovered', 'memory', 'exported', 'undone', 'approval', 'approval_result', 'steered', 'handover', 'substituted'])
const forcing = new Set()
const tabs = ['seats', 'roles', 'room', 'detail']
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
const reopen = '请用本机启动窗口给出的完整地址打开房间。'
let token = readLaunchToken()
const creditNotes = {
  neon: '关：订阅额度用完就停。开：用完后继续用 AI Credits。',
  claude: '关：动用超额用量的回复不采用。开：照常采用（超额本身需在 Claude 账号里开启）。',
  codex: '关：额度用到 95% 就不再发送。开：继续发送，用完后扣 credits。',
}
const autoNote = '开：你在房间里发言时，这一席会看到并决定回应或略过。每次发言最多多用这一席一次额度。'
const catalogRequested = new Set()
const accessLabels = { text: '只回文字', read: '可读工作文件夹', ask: '可读写，改动和命令先问我', write: '可读写工作文件夹' }
const askingSeats = ['neon', 'claude', 'codex']
const seatFields = new Map()
const rosterLines = new Map()
let snapshot = null
let editing = null
const sceneModes = { chat: '群聊 · 同时回', round: '群聊 · 依次回', relay: '接力', review: '评审', route: '自动分派' }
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
    const autoLine = elt('label', 'check')
    const autoBox = elt('input')
    autoBox.type = 'checkbox'
    autoBox.id = 'auto-' + seat
    autoBox.disabled = true
    autoBox.setAttribute('aria-label', nameOf(seat) + ' 群聊发言时主动参与')
    autoLine.append(autoBox, elt('span', '', '群聊发言时主动参与'))
    form.append(heading, identity, provider, selected, quota, modelLabel, foot, catalogLine, accessLabel, sessionLine, autoLine, elt('small', '', autoNote), creditsLine, creditsNote)
    byId('settings').append(form)
    // Who answers is now set by the scene; the old per-seat switch stays for the terminal only.
    autoLine.hidden = true
    autoLine.nextElementSibling && (autoLine.nextElementSibling.hidden = true)
    const fields = { model, effort, modelPick, effortPick, catalogNote, reload, quota, auto: autoBox, access: accessPick, useList: false,
      headingName, nameInput, nameSave, pick, reset,
      selected, provider, save, credits, session, fresh, dirty: false }
    autoBox.addEventListener('change', () => mutate({ type: 'auto', seat, enabled: autoBox.checked }))
    modelPick.addEventListener('change', () => fillEfforts(seat, modelPick.value, effortPick.value))
    seatFields.set(seat, fields)
    credits.addEventListener('change', () => mutate({ type: 'credits', seat, allow: credits.checked }))
    form.addEventListener('input', event => {
      if (event.target === credits || event.target === autoBox) return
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
  byId('start').disabled = locked || blank || (!single && !['scene', 'relay', 'route', 'review'].includes(recipient)) ||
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
  byId('new-room-save').disabled = locked || working || !byId('new-room-name').value.trim()
  for (const button of byId('room-list').querySelectorAll('button')) button.disabled = locked || working || button.getAttribute('aria-current') === 'true'
  byId('workspace-path').disabled = byId('workspace-save').disabled = byId('workspace-default').disabled = byId('mentions').disabled = byId('fallback').disabled = locked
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
    const attachmentPanel = elt('details')
    attachmentPanel.append(elt('summary', '', String(attachment.name ?? '附件')),
      elt('pre', 'raw', shown(attachment.text)))
    target.append(attachmentPanel)
  }
  const details = elt('details')
  details.append(elt('summary', '', '查看完整事件字段'), elt('pre', 'raw', shown(event)))
  target.append(details)
}

// The files a turn changed in the working folder, with a way to undo that turn.
function filesBlock(event) {
  const changed = event.files?.changed ?? []
  if (!changed.length) return null
  const box = elt('div', 'files')
  const verbs = { A: '新建', M: '修改', D: '删除' }
  const names = changed.slice(0, 6).map(file => (verbs[file.status] ?? '改动') + ' ' + file.path).join('、') + (changed.length > 6 ? ' 等 ' + changed.length + ' 个' : '')
  box.append(elt('span', '', '这一轮在工作文件夹里：' + names))
  if (snapshot?.undone?.includes(event.event_id)) box.append(elt('small', '', '已撤销'))
  else {
    const undo = elt('button', 'small undo', forcing.has(event.event_id) ? '仍然撤销' : '撤销这一轮')
    undo.type = 'button'
    undo.dataset.ref = event.event_id
    undo.addEventListener('click', () => {
      const force = forcing.has(event.event_id)
      mutate({ type: 'undo', ref: event.event_id, force }, () => forcing.delete(event.event_id), true, message => {
        if (/仍然撤销/.test(message)) { forcing.add(event.event_id); undo.textContent = '仍然撤销'; return true }
        return false
      })
    })
    box.append(undo)
  }
  return box
}

// Replies and what Yan wrote are shown as Markdown; system notes stay plain text.
function eventBody(event) {
  if (event.kind === 'artifact' && event.passed) return elt('div', 'event-body passed', '（没有要补充的）')
  if (event.kind === 'original' && event.fromQueue) {
    const source = snapshot?.events.find(e => e.event_id === event.fromQueue)
    return elt('div', 'event-body plain', '见 #' + (source?.seq ?? '?') + (event.scope === 'round' ? '，开始一轮讨论。' : '。'))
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
    return body
  }
  return elt('div', 'event-body plain', event.text ?? '')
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
    item.append(button)
    return item
  }))
  const here = rooms.find(room => room.id === data.rooms?.current)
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
    item.append(elt('span', '', (i + 1) + '. ' + who + from + '：' + entry.request.text.slice(0, 80)), cancel)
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
    head.append(avatar(live.seat, 18), elt('span', 'event-role', nameOf(live.seat)), elt('b', '', '正在回复'))
    const body = elt('div', 'event-body md')
    if (live.text) body.append(renderMarkdown(document, live.text))
    else body.append(elt('span', 'hint', '等待第一段文字…'))
    item.append(head, body)
    return item
  }))
}

function renderEvents(events) {
  const list = byId('events')
  const last = events.at(-1)
  if (!events.some(event => event.seq === inspectedSeq)) inspectedSeq = last?.seq ?? null
  const rows = document.createDocumentFragment()
  for (const event of events) {
    const sys = !talk.has(event.kind)
    const item = elt('li', 'event-item' + (sys ? ' sys' : '') + (alerts.has(event.kind) ? ' alert' : ''))
    item.dataset.kind = event.kind
    item.dataset.actor = event.actor ?? event.seat ?? ''
    const action = elt('button', 'event')
    action.type = 'button'
    action.dataset.seq = event.seq
    action.dataset.kind = event.kind
    action.setAttribute('aria-pressed', String(inspectedSeq === event.seq))
    const head = elt('span', 'event-head')
    const label = event.kind === 'original' && event.scope === 'review' ? '评审 · ' + reviewStages[event.stage]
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
      elt('b', '', label))
    if (sys) head.append(elt('span', 'event-text', event.text ?? ''))
    if (event.at) head.append(elt('span', 'event-time', clock(event.at)))
    action.append(head)
    item.append(action)
    if (!sys) item.append(eventBody(event))
    else if (event.files?.changed?.length) item.append(filesBlock(event))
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

function apply(data, force = false) {
  validate(data)
  // Another room was opened: its record and revision start over.
  if (snapshot && data.roomId !== snapshot.roomId) {
    snapshot = null
    inspectedSeq = null
    for (const f of seatFields.values()) f.dirty = false
    byId('workspace-path').dataset.dirty = ''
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
    f.quota.textContent = quotaText(seat, data)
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
  renderScenes(data)
  fillRouter(data, routerDirty)
  const order = data.roles?.order ?? seats
  byId('recipient').querySelector('option[value=relay]').textContent = '接力 · ' + order.map(seat => nameOf(seat)).join(' → ')
  byId('mentions').checked = data.mentions === true
  byId('fallback').checked = data.fallback === true
  byId('review-chair').value = data.chair ?? ''
  const path = byId('workspace-path')
  if (!path.dataset.dirty) path.value = data.workspaceInUse ?? ''
  byId('workspace-note').textContent = data.workspaceIsDefault ? '当前用的是这个房间的默认文件夹' : '当前用的是你指定的文件夹'
  clearTimeout(poll)
  if (((data.task && active.has(data.task.state)) || data.routing) && !document.hidden) {
    poll = setTimeout(() => refresh(false), data.live ? 600 : 900)
  }
}

async function readResponse(response) {
  if (response.status === 401) {
    token = null
    try { sessionStorage.removeItem(tokenStorage) } catch { /* Storage is optional. */ }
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
    const response = await fetch('/api/room', { cache: 'no-store', credentials: 'omit', redirect: 'error',
      headers: { Authorization: 'Bearer ' + token } })
    const payload = await readResponse(response)
    if (busy) return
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
byId('refresh').addEventListener('click', () => refresh(true))
byId('task-text').addEventListener('input', updateButtons)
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
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return
  const draft = event.target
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
  if (type === 'start' && !['scene', 'relay', 'route', 'review', ...seats].includes(recipient)) return
  const command = type === 'start' && recipient === 'scene' ? { type: 'say', text: original }
    : type === 'start' && seats.includes(recipient) ? { type: 'ask', seat: recipient, text: original }
    : type === 'start' && recipient === 'review' ? { type: 'review', text: original }
    : type === 'start' && recipient === 'route' ? { type: 'route', text: original } : { type, text: original }
  mutate(command, () => {
    if (draft.value === original) draft.value = ''
  })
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
byId('workspace-path').addEventListener('input', () => { byId('workspace-path').dataset.dirty = '1' })
byId('workspace-form').addEventListener('submit', event => {
  event.preventDefault()
  mutate({ type: 'workspace', path: byId('workspace-path').value.trim() }, () => { byId('workspace-path').dataset.dirty = '' })
})
byId('workspace-default').addEventListener('click', () => mutate({ type: 'workspace', path: '' }, () => { byId('workspace-path').dataset.dirty = '' }))
byId('abort').addEventListener('click', () => mutate({ type: 'abort' }))
byId('continue').addEventListener('click', () => mutate({ type: 'continue' }))
byId('events').addEventListener('click', action => {
  if (action.target.closest('a')) return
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
window.addEventListener('hashchange', () => {
  if (new URLSearchParams(location.hash.slice(1)).has('room')) location.reload()
})
refresh(false)

import { renderMarkdown } from './markdown.js'

const seats = ['neon', 'claude', 'codex']
const names = { yan: 'Yan', neon: '基米氖', claude: 'Claude', codex: 'Codex', system: '系统' }
const letters = { yan: 'Y', neon: '氖', claude: 'C', codex: 'X' }
const roles = { yan: '房间使用者', neon: '整理需求', claude: '执行', codex: '验收' }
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
  complete: '完成', completed: '完成', decision: '决定', task_started: '任务开始'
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
const accessLabels = { text: '只回文字', read: '可读工作文件夹', write: '可读写工作文件夹' }
const seatFields = new Map()
const rosterLines = new Map()
let snapshot = null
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
  input.setAttribute('aria-label', names[seat] + ' ' + title)
  label.append(input)
  return [label, input]
}

function initSeats() {
  for (const seat of ['yan', ...seats]) {
    const row = elt('li')
    const avatar = elt('span', 'avatar ' + seat, letters[seat])
    avatar.setAttribute('aria-hidden', 'true')
    const info = elt('div', 'roster-text')
    const detail = elt('small', '', roles[seat])
    info.append(elt('b', '', names[seat]), detail)
    row.append(avatar, info)
    byId('roster').append(row)
    rosterLines.set(seat, detail)
  }
  for (const seat of seats) {
    const form = elt('form', 'seat-form')
    form.id = 'settings-' + seat
    const heading = elt('h3', '', names[seat])
    const selected = elt('small')
    selected.id = 'selected-' + seat
    const provider = elt('small')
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
    const reload = elt('button', 'quiet small', '重新读取型号')
    reload.type = 'button'
    reload.id = 'catalog-' + seat
    reload.addEventListener('click', () => loadCatalog(seat, true))
    catalogLine.append(catalogNote, reload)
    const quota = elt('small', 'quota')
    quota.id = 'quota-' + seat
    const save = elt('button', 'quiet', '保存选择')
    save.type = 'submit'
    save.id = 'save-' + seat
    save.disabled = true
    save.setAttribute('aria-label', '保存' + names[seat] + '选择')
    const foot = elt('div', 'seat-foot')
    foot.append(effortLabel, save)
    const creditsLine = elt('label', 'credits-line')
    const credits = elt('input')
    credits.type = 'checkbox'
    credits.id = 'credits-' + seat
    credits.disabled = true
    credits.setAttribute('aria-label', names[seat] + ' 订阅额度用完后使用 credits')
    creditsLine.append(credits, elt('span', '', '订阅额度用完后使用 credits'))
    const creditsNote = elt('small', '', creditNotes[seat])
    const sessionLine = elt('div', 'seat-foot')
    const session = elt('small')
    session.id = 'session-' + seat
    const fresh = elt('button', 'quiet', '开新会话')
    fresh.type = 'button'
    fresh.id = 'fresh-' + seat
    fresh.disabled = true
    fresh.setAttribute('aria-label', '让' + names[seat] + '下次开新会话')
    fresh.addEventListener('click', () => mutate({ type: 'reset', seat }))
    sessionLine.append(session, fresh)
    const accessLabel = elt('label', '', '能做什么')
    const accessPick = elt('select')
    accessPick.id = 'access-' + seat
    accessPick.disabled = true
    accessPick.setAttribute('aria-label', names[seat] + ' 能做什么')
    accessPick.append(...Object.entries(accessLabels).map(([value, text]) => option(value, text)))
    accessPick.addEventListener('change', () => mutate({ type: 'access', seat, level: accessPick.value }))
    accessLabel.append(accessPick)
    const autoLine = elt('label', 'credits-line')
    const autoBox = elt('input')
    autoBox.type = 'checkbox'
    autoBox.id = 'auto-' + seat
    autoBox.disabled = true
    autoBox.setAttribute('aria-label', names[seat] + ' 群聊发言时主动参与')
    autoLine.append(autoBox, elt('span', '', '群聊发言时主动参与'))
    form.append(heading, selected, provider, quota, modelLabel, foot, catalogLine, accessLabel, sessionLine, autoLine, elt('small', '', autoNote), creditsLine, creditsNote)
    byId('settings').append(form)
    const fields = { model, effort, modelPick, effortPick, catalogNote, reload, quota, auto: autoBox, access: accessPick, useList: false,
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
  select.setAttribute('aria-label', names[seat] + ' ' + title)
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
  if (seat === 'neon' && !reading) return '额度：官方 CLI 不提供读数'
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
  const target = single ? '@' + names[recipient] + ' 单席召请' : '@基米氖 开始接力'
  byId('start').textContent = working ? '排队：' + target : halted && !(task.state === 'blocked' && !task.opId && single && recipient !== task.seat)
    ? target + '（取代当前任务）' : target
  byId('start').disabled = locked || blank || (!single && recipient !== 'relay')
  byId('note').disabled = locked || blank
  const autoSeats = seats.filter(seat => snapshot?.auto?.[seat])
  byId('note').textContent = !autoSeats.length || halted ? '发言' : (working ? '发言（讨论排队）· ' : '发言 · ') + autoSeats.map(seat => names[seat]).join('、') + ' 可回应'
  byId('next').hidden = hasOpenTask || !snapshot?.queue?.length
  byId('next').disabled = locked
  byId('new-room-save').disabled = locked || working || !byId('new-room-name').value.trim()
  for (const button of byId('room-list').querySelectorAll('button')) button.disabled = locked || working || button.getAttribute('aria-current') === 'true'
  byId('workspace-path').disabled = byId('workspace-save').disabled = byId('workspace-default').disabled = byId('mentions').disabled = locked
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
  byId('task-detail').textContent = task ? [task.id, names[task.seat]].filter(Boolean).join(' · ') : '当前没有任务。'
  const reason = byId('task-reason')
  reason.textContent = task?.reason || ''
  if (task?.state === 'interrupted_needs_review' && task.opId) {
    reason.textContent += (reason.textContent ? '\n' : '') + '提交结果待核对。保留现有记录，不自动重发。'
  }
  reason.hidden = !reason.textContent
}

function renderInspector(event) {
  const target = byId('inspection-body')
  target.replaceChildren()
  if (!event) {
    target.append(elt('p', 'hint', '选择一条群聊记录查看原文与交接。'))
    return
  }
  const meta = elt('dl')
  for (const [label, value] of [['序号', event.seq], ['事件', kinds[event.kind] ?? event.kind], ['作者', names[event.actor] ?? event.actor], ['席位', names[event.seat] ?? event.seat], ['接收席位', names[event.toSeat]], ['型号 / 档位', event.selection && choiceLabel(event.selection)], ['任务', event.taskId], ['操作', event.opId]]) {
    if (value !== null && value !== undefined) meta.append(elt('dt', '', label), elt('dd', 'mono', String(value)))
  }
  target.append(meta, elt('pre', 'raw', event.text ?? ''))
  for (const ref of new Set([...(event.refs ?? []), ...(event.handoff_refs ?? [])])) {
    const source = snapshot.events.find(e => e.event_id === ref)
    if (!source) continue
    const link = elt('button', 'quiet ref', '查看依据 #' + source.seq + ' · ' + (kinds[source.kind] ?? source.kind))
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
    return body
  }
  return elt('div', 'event-body plain', event.text ?? '')
}

function showRooms(data) {
  const list = byId('room-list')
  const rooms = data.rooms?.list ?? []
  list.closest('aside').querySelector('h2').hidden = list.hidden = byId('new-room').hidden = !rooms.length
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
  byId('room-title').textContent = here ? here.name : '四席协作房间'
}

function showQueue(data) {
  const queue = data.queue ?? []
  const list = byId('queue')
  list.hidden = !queue.length
  list.replaceChildren(...queue.map((entry, i) => {
    const item = elt('li')
    const who = entry.request.type === 'ask' ? '@' + names[entry.request.seat] : entry.request.type === 'round' ? '讨论' : '三席接力'
    const from = entry.mentionedBy ? '（' + names[entry.mentionedBy.seat] + ' 点名）' : ''
    const cancel = elt('button', 'quiet small', '取消')
    cancel.type = 'button'
    cancel.addEventListener('click', () => mutate({ type: 'unqueue', id: entry.id }))
    item.append(elt('span', '', (i + 1) + '. ' + who + from + '：' + entry.request.text.slice(0, 80)), cancel)
    return item
  }))
}

function showLive(data) {
  const box = byId('live')
  const live = data.live
  if (!live) { box.hidden = true; box.replaceChildren(); return }
  const head = elt('span', 'event-head')
  head.append(elt('b', '', '正在回复'), elt('span', 'event-role', names[live.seat] ?? live.seat))
  const body = elt('div', 'event-body md')
  if (live.text) body.append(renderMarkdown(document, live.text))
  else body.append(elt('span', 'hint', '等待第一段文字…'))
  box.replaceChildren(head, body)
  box.hidden = false
}

function renderEvents(events) {
  const list = byId('events')
  const last = events.at(-1)
  if (!events.some(event => event.seq === inspectedSeq)) inspectedSeq = last?.seq ?? null
  const rows = document.createDocumentFragment()
  for (const event of events) {
    const item = elt('li', 'event-item')
    item.dataset.kind = event.kind
    item.dataset.actor = event.actor ?? ''
    const action = elt('button', 'event')
    action.type = 'button'
    action.dataset.seq = event.seq
    action.dataset.kind = event.kind
    action.setAttribute('aria-pressed', String(inspectedSeq === event.seq))
    const head = elt('span', 'event-head')
    const label = event.kind === 'original' && event.fromQueue ? '开始排队的请求'
      : event.kind === 'original' && event.scope === 'round' ? '群聊发言'
      : event.kind === 'original' && event.mentionedBy ? names[event.mentionedBy.seat] + ' 点名 ' + names[event.seat]
      : event.kind === 'original' && event.scope === 'single' ? '点名 ' + names[event.seat]
      : event.kind === 'queued' ? '排队' + (event.request?.type === 'ask' ? ' · @' + names[event.request.seat] : event.request?.type === 'round' ? ' · 讨论' : ' · 接力')
      : event.kind === 'artifact' ? '回复' : kinds[event.kind] ?? event.kind
    head.append(elt('span', 'seq', '#' + event.seq), elt('b', '', label),
      elt('span', 'event-role', names[event.actor ?? event.seat] ?? event.actor ?? event.seat ?? ''))
    if (event.at) head.append(elt('span', 'event-time', clock(event.at)))
    action.append(head)
    item.append(action, eventBody(event))
    rows.append(item)
  }
  list.replaceChildren(rows)
  byId('empty-events').hidden = events.length !== 0
  byId('empty-events').textContent = '此房间还没有群聊记录。'
  byId('event-count').textContent = events.length + ' 条'
  renderInspector(events.find(event => event.seq === inspectedSeq))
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
  }
  if (snapshot && data.revision < snapshot.revision) return
  const changed = !snapshot || snapshot.revision !== data.revision || force
  snapshot = data
  const simulated = data.mode === 'protocol-fixture'
  byId('mode').textContent = simulated ? '协议夹具 · 模拟接力' : '本机真实接入入口'
  byId('mode').dataset.mode = data.mode
  byId('mode-note').textContent = simulated ? '本次接力使用合成回执，不调用真实供应商。' : '各席位按当前接入状态派发。手选型号和档位后，仍需通过该席位的检验。'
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
    rosterLines.get(seat).textContent = roles[seat] + ' · ' + (label ?? '状态未知')
    if (!f.dirty) {
      f.model.value = selection?.model ?? ''
      f.effort.value = selection?.effort ?? ''
      if (f.useList) fillModels(seat, selection)
    }
    if (!catalog && !catalogRequested.has(seat)) queueMicrotask(() => loadCatalog(seat))
  }
  showTask(data.task)
  if (changed) renderEvents(data.events)
  showLive(data)
  showRooms(data)
  showQueue(data)
  byId('mentions').checked = data.mentions === true
  const path = byId('workspace-path')
  if (!path.dataset.dirty) path.value = data.workspaceInUse ?? ''
  byId('workspace-note').textContent = data.workspaceIsDefault ? '当前用的是这个房间的默认文件夹' : '当前用的是你指定的文件夹'
  clearTimeout(poll)
  if (data.task && active.has(data.task.state) && !document.hidden) {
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

async function mutate(command, success) {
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
    notify('')
  } catch (error) {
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
byId('recipient').addEventListener('change', updateButtons)
function postText(type) {
  const draft = byId('task-text')
  const original = draft.value
  if (byId(type).disabled) return
  const recipient = byId('recipient').value
  if (type === 'start' && recipient !== 'relay' && !seats.includes(recipient)) return
  const command = type === 'start' && seats.includes(recipient)
    ? { type: 'ask', seat: recipient, text: original } : { type, text: original }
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

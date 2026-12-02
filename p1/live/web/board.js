// The task board, checking by another seat, event triggers and the queue setting. room.js owns the
// conversation and hands in what is shared, as it does for desk.js.
const columns = [['queued', '排队'], ['running', '进行中'], ['waiting', '等你'], ['verify', '待验收'], ['failed', '未通过'], ['done', '完成'], ['stopped', '已中止']]
const scopes = { single: '点名', relay: '接力', chat: '群聊', round: '群聊', review: '评审' }
const talks = { talking: '商议中', agreed: '已定稿，等你批准', adopted: '你已采用，等你批准', stalled: '没谈拢，等你决定', dropped: '先不执行', executed: '已交去执行', reopened: '继续商议' }
const verdictText = { passed: '通过', failed: '不通过', unclear: '没给结论', checking: '验收中' }

export function initBoard(app) {
  const { byId, elt, option, button, mutate, notify, nameOf } = app
  let open = app.store.get('ai-room:board') === '1'
  let triggerEditing = null
  // On a phone that is unfolded (wide enough for two columns) the board stays beside the record.
  const remote = document.documentElement.dataset.remote === '1'
  const wide = window.matchMedia('(min-width: 700px)')
  const besides = () => remote && wide.matches
  const home = byId('board').parentElement, homeNext = byId('board').nextElementSibling

  function show(value) {
    open = value
    app.store.set('ai-room:board', open ? '1' : '0')
    if (besides()) {
      if (byId('board').parentElement !== byId('remote-side')) byId('remote-side').append(byId('board'))
      byId('board').hidden = false
      byId('thread').hidden = false
      byId('board-toggle').hidden = true
    } else {
      if (byId('board').parentElement !== home) home.insertBefore(byId('board'), homeNext)
      byId('board').hidden = !open
      byId('thread').hidden = open
      byId('board-toggle').hidden = false
      byId('board-toggle').setAttribute('aria-pressed', String(open))
      byId('board-toggle').textContent = open ? '回到记录' : '看板'
    }
    if ((open || besides()) && app.snapshot) render(app.snapshot)
  }
  wide.addEventListener('change', () => show(open))
  byId('board-toggle').addEventListener('click', () => show(!open))
  const jump = seq => { if (!besides()) show(false); app.reveal(seq) }

  const badge = (text, tone = '') => { const el = elt('span', 'badge', text); if (tone) el.dataset.tone = tone; return el }
  function taskCard(task, data) {
    const card = elt('div', 'card')
    card.dataset.state = task.state
    const head = elt('div', 'card-head')
    const title = elt('button', 'card-title', '#' + task.seq + ' ' + (task.consensus ? '商议' : scopes[task.scope] ?? task.scope) + ' · ' + task.seats.map(nameOf).join('、'))
    title.type = 'button'
    title.title = '回到记录里的这一条'
    title.addEventListener('click', () => jump(task.seq))
    head.append(title)
    card.append(head, elt('div', 'card-text', task.text))
    const marks = elt('div', 'card-marks')
    if (task.changed) marks.append(badge('改了 ' + task.changed + ' 个文件'))
    if (task.plan) marks.append(badge('只出计划'))
    if (task.consensus) marks.append(badge(talks[task.consensus] ?? task.consensus, ['agreed', 'adopted', 'stalled'].includes(task.consensus) ? 'warn' : task.consensus === 'executed' ? 'good' : ''))
    if (task.worktree) marks.append(badge('worktree 等你处理', 'warn'))
    if (task.fixes) marks.append(badge('按验收意见修改'))
    if (task.verdict) marks.append(badge((task.verdict.by ? nameOf(task.verdict.by) + ' ' : '') + '验收：' + verdictText[task.verdict.state],
      task.verdict.state === 'passed' ? 'good' : task.verdict.state === 'failed' ? 'bad' : 'warn'))
    if (task.redo) marks.append(badge('修改在 #' + task.redo.seq + (task.redo.passed ? '，已通过' : ''), task.redo.passed ? 'good' : ''))
    if (task.reason) marks.append(elt('small', 'card-reason', task.reason))
    if (marks.children.length) card.append(marks)
    const actions = elt('div', 'card-actions')
    const checking = task.verdict?.state === 'checking'
    const finished = ['verify', 'failed', 'done'].includes(task.state)
    if (finished && !checking && task.verdict?.state !== 'passed' && task.replies > 0) {
      actions.append(button('small', task.verdict ? '再验收一次' : '请另一席验收', () => mutate({ type: 'verify', task: task.id, seat: '' }, null, false, message => { notify(message); return true })))
    }
    if (task.state === 'failed' && !task.redo) actions.append(button('small primary', '交回作者修改', () => mutate({ type: 'fixfrom', task: task.id }, null, false, message => { notify(message); return true })))
    if (task.verdict?.seq) actions.append(button('small', '看验收记录', () => jump(task.verdict.seq)))
    if (task.state === 'waiting') actions.append(button('small', '去处理', () => jump(task.seq)))
    if (actions.children.length) card.append(actions)
    return card
  }
  function queueCard(entry, index, data) {
    const card = elt('div', 'card')
    card.dataset.state = 'queued'
    const who = entry.type === 'ask' ? '@' + nameOf(entry.seat) : entry.type === 'review' ? '评审' : entry.type === 'start' ? '接力' : '群聊'
    card.append(elt('div', 'card-head', (index + 1) + '. ' + who), elt('div', 'card-text', entry.text))
    const actions = elt('div', 'card-actions')
    if (index > 0) actions.append(button('small', '排到最前', () => mutate({ type: 'queuefront', id: entry.id })))
    actions.append(button('small', '取消', () => mutate({ type: 'unqueue', id: entry.id })))
    card.append(actions)
    return card
  }
  // Things that wait for Yan without being a task of their own: approvals, a plan, task worktrees.
  function waitingCards(data) {
    const cards = []
    for (const item of data.approvals ?? []) {
      const card = elt('div', 'card')
      card.dataset.state = 'waiting'
      card.append(elt('div', 'card-head', nameOf(item.seat) + (item.kind === 'command' ? ' 想运行命令' : ' 想改动文件')), elt('div', 'card-text mono', item.summary))
      const actions = elt('div', 'card-actions')
      actions.append(button('small', '拒绝', () => mutate({ type: 'approve', id: item.id, allow: false })), button('small primary', '允许', () => mutate({ type: 'approve', id: item.id, allow: true })))
      card.append(actions)
      cards.push(card)
    }
    if (data.pendingPlan) {
      const card = elt('div', 'card')
      card.dataset.state = 'waiting'
      const actions = elt('div', 'card-actions')
      actions.append(button('small', '去批准', () => jump(data.pendingPlan.seq)))
      card.append(elt('div', 'card-head', '#' + data.pendingPlan.seq + ' 的计划写好了'), elt('div', 'card-text', data.pendingPlan.text.slice(0, 160)), actions)
      cards.push(card)
    }
    return cards
  }
  function render(data) {
    renderSettings(data)
    if (!open && !besides()) return
    const board = data.board ?? { tasks: [], queue: [] }
    const groups = Object.fromEntries(columns.map(([key]) => [key, []]))
    board.queue.forEach((entry, i) => groups.queued.push(queueCard(entry, i, data)))
    groups.waiting.push(...waitingCards(data))
    // Newest first; the finished and stopped columns keep the latest dozen.
    for (const task of [...board.tasks].reverse()) {
      if (['done', 'stopped'].includes(task.state) && groups[task.state].length >= 12) continue
      groups[task.state]?.push(taskCard(task, data))
    }
    const shown = columns.filter(([key]) => groups[key].length || !['failed', 'stopped'].includes(key))
    byId('board').replaceChildren(...shown.map(([key, title]) => {
      const column = elt('section', 'board-column')
      column.dataset.state = key
      column.append(elt('h3', '', title + ' ' + groups[key].length), ...(groups[key].length ? groups[key] : [elt('p', 'hint', '—')]))
      return column
    }))
    for (const el of byId('board').querySelectorAll('button')) el.disabled = app.locked()
  }

  // Room settings that belong with the board: checking, the queue after a restart, event triggers.
  byId('verify-mode').addEventListener('change', () => mutate({ type: 'verifymode', mode: byId('verify-mode').value }))
  byId('suggest-seat').addEventListener('change', () => mutate({ type: 'suggest', seat: byId('suggest-seat').value }))
  byId('autoresume').addEventListener('change', () => mutate({ type: 'autoresume', enabled: byId('autoresume').checked }))
  const targetText = target => ({ scene: '按当前情景', chat: '大家同时回' }[target] ?? '仅 ' + nameOf(target))
  const when = at => at ? new Date(at).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '还没有'
  function editTrigger(item) {
    triggerEditing = item?.id ?? null
    byId('trigger-name').value = item?.name ?? ''
    byId('trigger-text').value = item?.text ?? ''
    byId('trigger-kind').value = item?.kind ?? 'checks_failed'
    byId('trigger-kind').disabled = Boolean(item)
    byId('trigger-target').value = item?.target ?? 'scene'
    byId('trigger-cancel').hidden = !triggerEditing
    byId('trigger-save').textContent = triggerEditing ? '保存修改' : '保存触发'
  }
  function renderSettings(data) {
    byId('verify-mode').value = data.verify ?? 'off'
    byId('suggest-seat').value = data.suggest ?? ''
    for (const item of byId('suggest-seat').options) if (item.value) item.textContent = nameOf(item.value)
    byId('autoresume').checked = data.autoResume === true
    const kinds = data.triggerKinds ?? {}
    const pick = byId('trigger-kind')
    if (pick.options.length !== Object.keys(kinds).length) { const value = pick.value; pick.replaceChildren(...Object.entries(kinds).map(([key, text]) => option(key, text))); if (value) pick.value = value }
    const list = data.triggers ?? []
    byId('trigger-list').replaceChildren(...(list.length ? list.map(item => {
      const row = elt('li')
      const fired = data.events.findLast(e => e.kind === 'triggered' && e.ref === item.id && !e.quiet)
      const text = elt('span', '', (item.enabled ? '' : '（停用）') + (item.name || item.text.slice(0, 30)))
      text.append(elt('small', '', (kinds[item.kind] ?? item.kind) + ' · ' + targetText(item.target) + ' · 上次触发 ' + when(fired?.at)))
      if (item.kind === 'webhook') {
        // The command a local script runs; the address itself changes with every start, so the helper looks it up.
        const command = 'node ' + JSON.stringify(data.hooks?.script ?? 'trigger.mjs') + ' ' + item.secret
        const line = elt('code', 'hook-line', command)
        text.append(line)
        row.append(text, button('small', '复制命令', async () => { try { await navigator.clipboard.writeText(command); notify('已复制。在脚本里运行这条命令就会触发；后面可以加一段文字，或用 - 从标准输入读。') } catch { notify('没能复制，请手动选中命令。') } }))
      } else row.append(text)
      row.append(button('small', '试一次', () => mutate({ type: 'triggerrun', id: item.id }, null, true)),
        button('small', item.enabled ? '停用' : '启用', () => mutate({ type: 'triggersave', trigger: { ...item, enabled: !item.enabled } })),
        button('small', '编辑', () => editTrigger(item)), button('small', '删除', () => mutate({ type: 'triggerdelete', id: item.id })))
      return row
    }) : [elt('li', 'hint', '还没有事件触发。')]))
  }
  byId('trigger-cancel').addEventListener('click', () => editTrigger(null))
  byId('trigger-form').addEventListener('submit', event => {
    event.preventDefault()
    const text = byId('trigger-text').value.trim()
    if (!text) { byId('trigger-note').textContent = '先写好事情发生时要发的内容。'; return }
    const existing = (app.snapshot?.triggers ?? []).find(item => item.id === triggerEditing)
    const trigger = { ...(existing ?? {}), id: triggerEditing ?? '', name: byId('trigger-name').value.trim(), text, kind: existing?.kind ?? byId('trigger-kind').value,
      target: byId('trigger-target').value, enabled: existing?.enabled ?? true }
    mutate({ type: 'triggersave', trigger }, () => { editTrigger(null); byId('trigger-note').textContent = '' }, false, message => { byId('trigger-note').textContent = message; return true })
  })
  show(open)

  return {
    render, show,
    roomChanged() { editTrigger(null) },
    lock(locked) {
      for (const id of ['verify-mode', 'autoresume', 'trigger-save', 'suggest-seat']) byId(id).disabled = locked
      for (const el of byId('board').querySelectorAll('button')) el.disabled = locked
      for (const el of byId('trigger-list').querySelectorAll('button')) el.disabled = locked
    },
  }
}

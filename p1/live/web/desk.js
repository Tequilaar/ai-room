// The parts of the page that make the room work like a desktop agent: the room's folders, context and
// summary, schedules and worktree setting; the file browser; the terminal, preview and git panels; the
// theme and the search box. room.js owns the conversation and the composer and hands in what is shared.
const seats = ['neon', 'claude', 'codex']
const days = ['日', '一', '二', '三', '四', '五', '六']

export function initDesk(app) {
  const { byId, elt, option, button, mutate, request, notify, nameOf } = app
  const native = window.webkit?.messageHandlers?.airoom ?? null
  let foldersDirty = false, contextDirty = false, previewDirty = false, scheduleEditing = null
  let filesFolder = 0, filesPath = '', fileOpen = null, fileEdit = null
  let shellTimer = null, gitLoaded = false

  // Theme: follow the system, light or dark; remembered on this computer.
  const themes = { auto: '跟随系统', light: '浅色', dark: '深色' }
  const applyTheme = value => {
    const theme = themes[value] ? value : 'auto'
    if (theme === 'auto') document.documentElement.removeAttribute('data-theme')
    else document.documentElement.dataset.theme = theme
    byId('theme').textContent = themes[theme]
    app.store.set('ai-room:theme', theme)
  }
  applyTheme(app.store.get('ai-room:theme') ?? 'auto')
  byId('theme').addEventListener('click', () => {
    const order = ['auto', 'light', 'dark']
    applyTheme(order[(order.indexOf(app.store.get('ai-room:theme') ?? 'auto') + 1) % 3])
  })

  // Search: typing filters this room's record; Enter searches every room.
  const search = byId('search')
  const results = byId('search-results')
  const filterRoom = () => {
    const q = search.value.trim().toLowerCase()
    let hits = 0
    for (const item of byId('events').children) {
      const miss = Boolean(q) && !item.textContent.toLowerCase().includes(q)
      item.classList.toggle('miss', miss)
      if (q && !miss) hits++
    }
    byId('event-count').textContent = q ? hits + ' / ' + byId('events').children.length + ' 条' : byId('events').children.length + ' 条'
  }
  search.addEventListener('input', () => { filterRoom(); if (!search.value.trim()) results.hidden = true })
  search.addEventListener('keydown', async event => {
    if (event.key === 'Escape') { search.value = ''; filterRoom(); results.hidden = true; return }
    if (event.key !== 'Enter' || event.isComposing) return
    event.preventDefault()
    const q = search.value.trim()
    if (!q) return
    results.hidden = false
    results.replaceChildren(elt('div', 'search-note', '正在搜索所有房间…'))
    try {
      const found = (await request('/api/search?q=' + encodeURIComponent(q))).results
      results.replaceChildren(...(found.length ? found.map(hit => {
        const item = elt('button')
        item.type = 'button'
        item.append(elt('small', '', hit.room + ' · #' + hit.seq + ' · ' + (hit.actor === 'yan' ? 'Yan' : nameOf(hit.actor) ?? '')), elt('span', '', hit.snippet))
        item.addEventListener('click', async () => {
          results.hidden = true
          if (hit.roomId !== app.snapshot?.roomId) await mutate({ type: 'openroom', id: hit.roomId })
          app.reveal(hit.seq)
        })
        return item
      }) : [elt('div', 'search-note', '所有房间里都没有找到“' + q + '”。')]))
    } catch (error) { results.replaceChildren(elt('div', 'search-note', error.message)) }
  })
  document.addEventListener('click', event => { if (!event.target.closest('.top-search')) results.hidden = true })
  document.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') { event.preventDefault(); search.focus(); search.select() }
  })

  // Folders of the room: list, add (typed or picked in the app), make main, remove.
  const folderList = () => app.snapshot?.workspaceIsDefault ? [] : [...(app.snapshot?.foldersInUse ?? [])]
  const saveFolders = list => mutate({ type: 'folders', list }, () => { byId('workspace-path').value = ''; foldersDirty = false })
  function renderFolders(data) {
    const list = data.workspaceIsDefault ? [] : data.foldersInUse ?? []
    byId('folder-list').replaceChildren(...(list.length ? list.map((path, i) => {
      const row = elt('li')
      row.append(elt('span', '', path), ...(i === 0 ? [elt('b', '', '主')] : [button('small', '设为主', () => saveFolders([path, ...list.filter(other => other !== path)]))]),
        button('small', '移除', () => saveFolders(list.filter(other => other !== path))))
      return row
    }) : [elt('li', 'hint', '还没有附文件夹，用的是这个房间自己的默认文件夹：' + (data.workspaceInUse ?? ''))]))
    byId('workspace-note').textContent = data.workspaceIsDefault ? '当前用的是这个房间的默认文件夹' : '共 ' + list.length + ' 个文件夹'
    byId('folder-pick').hidden = !native
  }
  byId('workspace-path').addEventListener('input', () => { foldersDirty = true })
  byId('workspace-form').addEventListener('submit', event => {
    event.preventDefault()
    const path = byId('workspace-path').value.trim()
    if (path) saveFolders([...folderList(), path])
  })
  byId('workspace-default').addEventListener('click', () => saveFolders([]))
  byId('folder-pick').addEventListener('click', () => native?.postMessage({ type: 'pickFolders' }))
  window.airoomNative = window.airoomNative ?? {}
  window.airoomNative.onFolders = paths => { if (Array.isArray(paths) && paths.length) saveFolders([...folderList(), ...paths.filter(path => !folderList().includes(path))]) }

  // Isolation
  byId('isolation').addEventListener('change', () => mutate({ type: 'isolation', mode: byId('isolation').value }))

  // Context and the room summary.
  const contextFields = ['context-lines', 'context-chars', 'context-auto', 'summary-seat', 'summary-model', 'summary-effort']
  for (const id of contextFields) byId(id).addEventListener('input', () => { contextDirty = true; fillSummaryLists(app.snapshot, true) })
  function fillSummaryLists(data, keep) {
    const seat = byId('summary-seat').value
    const items = data?.catalogs?.[seat]?.items ?? []
    byId('summary-models').replaceChildren(...items.map(item => option(item.model, item.label ?? item.model)))
    const model = items.find(item => item.model === byId('summary-model').value)
    byId('summary-efforts').replaceChildren(...(model?.efforts ?? []).map(effort => option(effort, effort)))
    if (!keep) return
  }
  function renderContext(data) {
    if (!contextDirty) {
      byId('context-lines').value = data.context?.lines ?? 40
      byId('context-chars').value = data.context?.chars ?? 24000
      byId('context-auto').checked = data.context?.summary === true
      byId('summary-seat').value = data.summarizer?.seat ?? 'claude'
      byId('summary-model').value = data.summarizer?.model ?? ''
      byId('summary-effort').value = data.summarizer?.effort ?? ''
    }
    fillSummaryLists(data)
    const summary = data.summary
    byId('summary-box').hidden = !summary
    if (summary) {
      byId('summary-head').textContent = '房间摘要（整理到 #' + summary.upTo + '，' + nameOf(summary.by?.seat) + ' ' + (summary.by?.model ?? '') + '）'
      byId('summary-text').textContent = summary.text
    }
    byId('context-note').textContent = data.summarizing ? '正在整理摘要（' + nameOf(data.summarizing.seat) + '）…'
      : '摘要之后还有 ' + (data.unsummarized ?? 0) + ' 条记录' + ((data.unsummarized ?? 0) > (data.context?.lines ?? 40) ? '，新会话只看得到最近 ' + (data.context?.lines ?? 40) + ' 条' : '')
    byId('summarize').disabled = app.locked() || Boolean(data.summarizing)
  }
  byId('context-form').addEventListener('submit', event => {
    event.preventDefault()
    mutate({ type: 'context', lines: Number(byId('context-lines').value), chars: Number(byId('context-chars').value), summary: byId('context-auto').checked,
      seat: byId('summary-seat').value, model: byId('summary-model').value.trim(), effort: byId('summary-effort').value.trim() }, () => { contextDirty = false })
  })
  byId('summarize').addEventListener('click', () => mutate({ type: 'summarize' }))

  // Schedules
  byId('schedule-days').replaceChildren(...days.map((name, i) => {
    const label = elt('label')
    const box = elt('input')
    box.type = 'checkbox'
    box.value = String(i)
    box.id = 'schedule-day-' + i
    label.append(box, elt('span', '', name))
    return label
  }))
  const syncSchedule = () => {
    const kind = byId('schedule-kind').value
    byId('schedule-daily').hidden = byId('schedule-days').hidden = kind !== 'daily'
    byId('schedule-interval').hidden = kind !== 'interval'
    byId('schedule-once').hidden = kind !== 'once'
  }
  byId('schedule-kind').addEventListener('change', syncSchedule)
  syncSchedule()
  const describe = item => item.kind === 'daily' ? '每天 ' + item.time + (item.days.length && item.days.length < 7 ? '（周' + item.days.map(d => days[d]).join('、') + '）' : '')
    : item.kind === 'interval' ? '每隔 ' + item.minutes + ' 分钟' : '一次：' + new Date(item.at).toLocaleString('zh-CN', { hour12: false })
  const when = at => at ? new Date(at).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
  function editSchedule(item) {
    scheduleEditing = item?.id ?? null
    byId('schedule-name').value = item?.name ?? ''
    byId('schedule-text').value = item?.text ?? ''
    byId('schedule-target').value = item?.target ?? 'scene'
    byId('schedule-kind').value = item?.kind ?? 'daily'
    byId('schedule-time').value = item?.time ?? '09:00'
    for (let i = 0; i < 7; i++) byId('schedule-day-' + i).checked = Boolean(item?.days?.includes(i))
    byId('schedule-minutes').value = item?.minutes ?? 60
    byId('schedule-at').value = item?.at ? new Date(new Date(item.at).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''
    byId('schedule-catchup').checked = item?.catchUp === true
    byId('schedule-cancel').hidden = !scheduleEditing
    byId('schedule-save').textContent = scheduleEditing ? '保存修改' : '保存定时'
    syncSchedule()
  }
  function renderSchedules(data) {
    const list = data.schedules ?? []
    byId('schedule-list').replaceChildren(...(list.length ? list.map(item => {
      const row = elt('li')
      const text = elt('span', '', (item.enabled ? '' : '（停用）') + (item.name || item.text.slice(0, 30)))
      const times = data.scheduleTimes?.[item.id] ?? {}
      text.append(elt('small', '', describe(item) + ' · ' + ({ scene: '按当前情景', chat: '大家同时回' }[item.target] ?? '仅 ' + nameOf(item.target)) +
        (item.catchUp ? ' · 错过后补发' : '') + ' · 上次 ' + when(times.lastRun) + ' · 下次 ' + when(times.next)))
      row.append(text, button('small', '现在发', () => mutate({ type: 'schedulerun', id: item.id }, null, true)),
        button('small', item.enabled ? '停用' : '启用', () => mutate({ type: 'schedulesave', schedule: { ...item, enabled: !item.enabled } })),
        button('small', '编辑', () => editSchedule(item)), button('small', '删除', () => mutate({ type: 'scheduledelete', id: item.id })))
      return row
    }) : [elt('li', 'hint', '还没有定时任务。')]))
  }
  byId('schedule-cancel').addEventListener('click', () => editSchedule(null))
  byId('schedule-form').addEventListener('submit', event => {
    event.preventDefault()
    const kind = byId('schedule-kind').value
    const text = byId('schedule-text').value.trim()
    if (!text) { byId('schedule-note').textContent = '先写好到点要发的内容。'; return }
    const existing = (app.snapshot?.schedules ?? []).find(item => item.id === scheduleEditing)
    const schedule = { id: scheduleEditing ?? '', name: byId('schedule-name').value.trim(), text, target: byId('schedule-target').value, kind, enabled: existing?.enabled ?? true,
      catchUp: byId('schedule-catchup').checked,
      ...(kind === 'daily' ? { time: byId('schedule-time').value, days: [...Array(7).keys()].filter(i => byId('schedule-day-' + i).checked) }
        : kind === 'interval' ? { minutes: Number(byId('schedule-minutes').value) } : { at: byId('schedule-at').value ? new Date(byId('schedule-at').value).toISOString() : '' }) }
    mutate({ type: 'schedulesave', schedule }, () => { editSchedule(null); byId('schedule-note').textContent = '' }, false, message => { byId('schedule-note').textContent = message; return true })
  })

  // Files: browse the room's folders, preview a file, reference it with @.
  async function openFolder(index, path) {
    filesFolder = index; filesPath = path
    const crumbs = byId('files-crumbs')
    const parts = path ? path.split('/') : []
    crumbs.replaceChildren(button('small', '根', () => openFolder(index, '')), ...parts.map((part, i) => button('small', '/ ' + part, () => openFolder(index, parts.slice(0, i + 1).join('/')))))
    try {
      const listing = await request('/api/files?folder=' + index + '&path=' + encodeURIComponent(path))
      byId('files-tree').replaceChildren(...listing.entries.map(entry => {
        const item = elt('li')
        const pick = elt('button')
        pick.type = 'button'
        const rel = (path ? path + '/' : '') + entry.name
        pick.append(elt('span', '', (entry.dir ? '▸ ' : '  ') + entry.name), elt('small', '', entry.dir ? (entry.heavy ? '较大' : '') : size(entry.size)))
        pick.setAttribute('aria-current', String(fileOpen?.path === rel))
        pick.addEventListener('click', () => entry.dir ? openFolder(index, rel) : openFile(index, rel))
        item.append(pick)
        return item
      }))
      byId('files-note').textContent = listing.entries.length ? '' : '这个文件夹是空的。'
    } catch (error) { byId('files-note').textContent = error.message; byId('files-tree').replaceChildren() }
  }
  const size = bytes => bytes == null ? '' : bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB'
  // Editing a text file here: what was opened is remembered, so saving over a change made meanwhile (by a
  // seat, or in another program) is refused unless Yan says so.
  const stopEdit = () => { fileEdit = null; byId('file-edit-bar').hidden = true; byId('file-force').hidden = true; byId('file-edit-note').textContent = '' }
  async function saveEdit(force) {
    if (!fileEdit) return
    const { folder, path, stamp, area } = fileEdit
    try {
      await request('/api/file?folder=' + folder + '&path=' + encodeURIComponent(path), { method: 'POST', json: { text: area.value, stamp, force } })
      stopEdit()
      notify('已保存 ' + path + '。')
      await openFile(folder, path)
    } catch (error) {
      byId('file-edit-note').textContent = error.message
      byId('file-force').hidden = !/又被改过/.test(error.message)
    }
  }
  byId('file-edit').addEventListener('click', () => {
    if (!fileOpen?.text || fileEdit) return
    const area = elt('textarea', 'file-editor')
    area.value = fileOpen.text.value
    area.spellcheck = false
    area.setAttribute('aria-label', '编辑 ' + fileOpen.path)
    fileEdit = { folder: fileOpen.folder, path: fileOpen.path, stamp: fileOpen.text.stamp, area }
    byId('file-body').replaceChildren(area)
    byId('file-edit-bar').hidden = false
    byId('file-edit').hidden = true
    area.focus()
    area.addEventListener('keydown', event => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') { event.preventDefault(); saveEdit(false) } })
  })
  byId('file-save').addEventListener('click', () => saveEdit(false))
  byId('file-force').addEventListener('click', () => saveEdit(true))
  byId('file-cancel').addEventListener('click', () => { const open = fileOpen; stopEdit(); if (open) openFile(open.folder, open.path) })
  byId('file-new').addEventListener('click', async () => {
    const name = (prompt('新文件的名字（建在当前这一层）：', '') ?? '').trim()
    if (!name) return
    const path = (filesPath ? filesPath + '/' : '') + name
    try {
      await request('/api/file?folder=' + filesFolder + '&path=' + encodeURIComponent(path), { method: 'POST', json: { text: '', create: true } })
      await openFolder(filesFolder, filesPath)
      await openFile(filesFolder, path)
      byId('file-edit').click()
    } catch (error) { byId('files-note').textContent = error.message }
  })
  async function openFile(index, path) {
    stopEdit()
    fileOpen = { folder: index, path }
    byId('file-view').hidden = false
    byId('file-edit').hidden = true
    byId('file-title').textContent = path.split('/').pop()
    const body = byId('file-body')
    body.replaceChildren(elt('p', 'hint', '正在读取…'))
    try {
      const file = await request('/api/file?folder=' + index + '&path=' + encodeURIComponent(path))
      byId('file-meta').textContent = path + ' · ' + size(file.size) + (file.truncated ? ' · 只显示前 1 MB' : '')
      // Only whole text files can be edited here; a file shown in part would be cut short by saving it.
      if (file.kind === 'text' && !file.truncated) { fileOpen.text = { value: file.text, stamp: file.stamp }; byId('file-edit').hidden = false }
      if (file.kind === 'text') {
        const box = elt('div', 'preview-text')
        box.append(...file.text.split('\n').map(line => elt('div', '', line || ' ')))
        body.replaceChildren(box)
      } else if (file.kind === 'image') {
        const blob = await request('/api/raw?folder=' + index + '&path=' + encodeURIComponent(path), { as: 'blob' })
        const img = elt('img', 'preview-img')
        img.src = URL.createObjectURL(blob)
        img.alt = path
        body.replaceChildren(img)
      } else body.replaceChildren(elt('p', 'hint', '二进制文件，不预览。'))
    } catch (error) { body.replaceChildren(elt('p', 'hint', error.message)) }
    for (const item of byId('files-tree').querySelectorAll('button')) item.setAttribute('aria-current', 'false')
  }
  byId('files-folder').addEventListener('change', () => openFolder(Number(byId('files-folder').value), ''))
  byId('file-mention').addEventListener('click', () => {
    const folders = app.snapshot?.foldersInUse ?? []
    if (fileOpen && folders[fileOpen.folder]) app.addReference(folders[fileOpen.folder], fileOpen.path)
  })
  function renderFolderPicks(data) {
    const folders = data.foldersInUse ?? []
    for (const id of ['files-folder', 'shell-folder']) {
      const select = byId(id)
      const value = select.value
      const options = folders.map((path, i) => option(String(i), (i ? '' : '主 · ') + path.split('/').pop()))
      if (options.map(o => o.textContent).join() !== [...select.options].map(o => o.textContent).join()) select.replaceChildren(...options)
      select.value = [...select.options].some(o => o.value === value) ? value : '0'
    }
  }

  // Terminal
  async function loadShell() {
    clearTimeout(shellTimer)
    let data
    try { data = await request('/api/shell') } catch { return }
    const runs = data.runs.filter(run => run.kind === 'command').reverse()
    byId('shell-runs').replaceChildren(...runs.map(run => {
      const box = elt('div', 'term-run')
      const head = elt('header')
      head.append(elt('code', '', '$ ' + run.command), elt('small', '', run.running ? '运行中' : '退出码 ' + (run.exitCode ?? (run.signal ? '已停止' : '?'))))
      if (run.running) head.append(button('small', '停止', () => tool({ type: 'shellstop', id: run.id }).then(loadShell)))
      head.append(button('small', '附到输入框', () => app.appendDraft('```\n$ ' + run.command + '\n' + run.output.slice(-6000) + '\n```')))
      const out = elt('pre', 'term-out', run.output || '（还没有输出）')
      box.append(head, out)
      requestAnimationFrame(() => { out.scrollTop = out.scrollHeight })
      return box
    }))
    const preview = data.preview
    byId('preview-output').textContent = preview?.output ?? ''
    byId('preview-note').textContent = preview ? (preview.running ? '运行中' + (preview.url ? ' · ' + preview.url : '') : '已停止（退出码 ' + (preview.exitCode ?? '?') + '）') : '没有在运行'
    const url = byId('preview-url').value.trim() || app.snapshot?.preview?.url || preview?.url || ''
    const frame = byId('preview-frame')
    if (preview?.running && url && frame.dataset.url !== url) { frame.dataset.url = url; frame.src = url; frame.hidden = false }
    if (!preview?.running) { frame.hidden = true; frame.dataset.url = '' }
    if (data.runs.some(run => run.running) && !document.hidden && app.activeTab() === 'tools') shellTimer = setTimeout(loadShell, 1000)
  }
  const tool = body => request('/api/tools', { method: 'POST', json: body })
  byId('shell-form').addEventListener('submit', async event => {
    event.preventDefault()
    const command = byId('shell-command').value.trim()
    if (!command) return
    try { await tool({ type: 'shellrun', command, folder: Number(byId('shell-folder').value) }); byId('shell-command').value = ''; loadShell() }
    catch (error) { notify(error.message) }
  })
  // Preview
  for (const id of ['preview-command', 'preview-url']) byId(id).addEventListener('input', () => { previewDirty = true })
  byId('preview-form').addEventListener('submit', event => {
    event.preventDefault()
    mutate({ type: 'preview', command: byId('preview-command').value.trim(), url: byId('preview-url').value.trim() }, () => { previewDirty = false })
  })
  byId('preview-start').addEventListener('click', async () => {
    try { await tool({ type: 'previewstart' }); loadShell() } catch (error) { byId('preview-note').textContent = error.message }
  })
  byId('preview-stop').addEventListener('click', async () => { try { await tool({ type: 'previewstop' }); setTimeout(loadShell, 500) } catch (error) { byId('preview-note').textContent = error.message } })
  byId('preview-reload').addEventListener('click', () => { const frame = byId('preview-frame'); if (frame.src) frame.src = frame.src })
  byId('preview-shot').addEventListener('click', async () => {
    const url = byId('preview-frame').dataset.url || byId('preview-url').value.trim()
    if (!url) { byId('preview-note').textContent = '先启动预览或填好地址。'; return }
    byId('preview-note').textContent = '正在截图…'
    try { const meta = await tool({ type: 'screenshot', url }); app.addAttachment(meta); byId('preview-note').textContent = '截图已附到输入框。' }
    catch (error) { byId('preview-note').textContent = error.message }
  })
  // Git and pull requests
  async function loadGit() {
    gitLoaded = true
    const body = byId('git-body')
    body.textContent = '正在读取…'
    try {
      const data = await request('/api/git')
      if (!data.repo) { body.textContent = '主文件夹 ' + (data.folder ?? '') + ' 不在 git 仓库里。'; byId('pr-create').disabled = true; return }
      const repo = data.repo
      const lines = [elt('div', '', '分支 '), elt('div', '', '')]
      lines[0].append(elt('b', '', repo.branch ?? '（无）'), ' · ' + (repo.changes ? repo.changes + ' 个文件有改动' : '没有未提交的改动') +
        (repo.upstream ? ' · 相对 ' + repo.upstream + ' 领先 ' + repo.ahead + '、落后 ' + repo.behind : ' · 还没推送到远端'))
      if (data.pr) {
        const pr = data.pr
        const link = elt('a', '', '#' + pr.number + ' ' + pr.title)
        link.href = pr.url
        link.target = '_blank'
        lines[1].append('拉取请求 ', link, ' · ' + ({ OPEN: '开着', MERGED: '已合并', CLOSED: '已关闭' }[pr.state] ?? pr.state) + (pr.draft ? '（草稿）' : '') +
          (pr.review ? ' · 审查：' + ({ APPROVED: '已批准', CHANGES_REQUESTED: '要求修改', REVIEW_REQUIRED: '等待审查' }[pr.review] ?? pr.review) : ''))
        const checks = elt('div', 'pr-checks')
        checks.append(elt('span', 'pass', '通过 ' + pr.checks.pass), elt('span', 'fail', '失败 ' + pr.checks.fail), elt('span', 'pending', '进行中 ' + pr.checks.pending),
          ...(pr.failing.length ? [elt('span', 'fail', '：' + pr.failing.join('、'))] : []))
        lines.push(checks)
      } else lines[1].textContent = data.prError ?? (repo.github ? (repo.gh ? '当前分支还没有拉取请求。' : '没有找到 GitHub CLI（gh），读不到拉取请求。') : 'origin 不是 GitHub。')
      body.replaceChildren(...lines)
      byId('pr-create').disabled = Boolean(data.pr) || !repo.github || !repo.gh
    } catch (error) { body.textContent = error.message }
  }
  byId('git-refresh').addEventListener('click', loadGit)
  byId('pr-create').addEventListener('click', async () => {
    if (!confirm('会把当前分支推送到 GitHub，并用提交记录创建一个拉取请求。继续吗？')) return
    byId('git-note').textContent = '正在推送并创建…'
    try { const { url } = await tool({ type: 'createpr', confirm: true }); byId('git-note').textContent = '已创建：' + url; loadGit() }
    catch (error) { byId('git-note').textContent = error.message }
  })

  // Phone access: on or off, pairing a phone (QR code and code), the paired phones.
  let remoteTimer = null
  const remoteAt = at => at ? new Date(at).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
  function renderRemote(state) {
    byId('remote-on').checked = state.enabled
    byId('remote-awake').checked = state.keepAwake
    byId('remote-awake').disabled = !state.enabled
    byId('remote-state').textContent = state.error ? state.error
      : !state.enabled ? '关着。' : state.running ? '开着：手机在 Tailscale 里打开 ' + state.address + (state.tailscale?.name ? '（或 http://' + state.tailscale.name + ':' + state.address.split(':').pop() + '）' : '') : '正在打开…'
    byId('remote-pair').disabled = !state.running
    const pairing = state.pairing
    byId('remote-pairing').hidden = !pairing
    if (pairing) {
      if (byId('remote-qr').dataset.code !== pairing.code) {
        const picture = new Image()
        picture.alt = '配对二维码'
        picture.src = 'data:image/svg+xml;base64,' + btoa(pairing.svg)
        byId('remote-qr').replaceChildren(picture)
        byId('remote-qr').dataset.code = pairing.code
      }
      byId('remote-code').textContent = pairing.code.slice(0, 3) + ' ' + pairing.code.slice(3)
      byId('remote-url').textContent = '用手机相机扫码，或在手机浏览器打开 ' + pairing.url.split('#')[0] + ' 再填这个码。'
      const left = Math.max(0, Math.round((Date.parse(pairing.expiresAt) - Date.now()) / 1000))
      byId('remote-expire').textContent = left ? '还有 ' + Math.floor(left / 60) + ' 分 ' + String(left % 60).padStart(2, '0') + ' 秒有效' : '已过期'
    }
    byId('remote-devices').replaceChildren(...(state.devices.length ? state.devices.map(device => {
      const row = elt('li')
      const text = elt('span', '', device.name)
      text.append(elt('small', '', (device.node ? 'Tailscale 设备 ' + device.node + ' · ' : '') + '配对于 ' + remoteAt(device.createdAt) + ' · 最近使用 ' + remoteAt(device.lastSeen)))
      row.append(text, button('small', '撤销', () => { if (confirm('撤销 ' + device.name + ' 的配对？它要重新配对才能再打开房间。')) remoteAct({ action: 'revoke', id: device.id }) }))
      return row
    }) : [elt('li', 'hint', '还没有配对过的手机。')]))
    clearTimeout(remoteTimer)
    if (pairing && app.activeTab() === 'tools' && !document.hidden) remoteTimer = setTimeout(loadRemote, pairing.code ? 1000 : 3000)
  }
  async function loadRemote() {
    try { renderRemote(await request('/api/remote')) }
    catch (error) { byId('remote-block').hidden = /没有手机访问|不存在的入口/.test(error.message); byId('remote-state').textContent = error.message }
  }
  async function remoteAct(body) {
    byId('remote-note').textContent = ''
    try { renderRemote(await request('/api/remote', { method: 'POST', json: body })) }
    catch (error) { byId('remote-note').textContent = error.message }
  }
  byId('remote-on').addEventListener('change', () => remoteAct({ action: 'enable', on: byId('remote-on').checked }))
  byId('remote-awake').addEventListener('change', () => remoteAct({ action: 'keepawake', on: byId('remote-awake').checked }))
  byId('remote-pair').addEventListener('click', () => remoteAct({ action: 'pair' }))
  byId('remote-cancel').addEventListener('click', () => remoteAct({ action: 'cancelpair' }))

  // Tabs that load on demand.
  app.onTab(name => {
    if (name === 'files' && !byId('files-tree').children.length) openFolder(Number(byId('files-folder').value || 0), '')
    if (name === 'tools') { loadShell(); if (!gitLoaded) loadGit(); loadRemote() }
  })

  return {
    render(data) {
      renderFolders(data)
      renderFolderPicks(data)
      byId('isolation').value = data.isolation ?? 'none'
      renderContext(data)
      renderSchedules(data)
      if (!previewDirty) { byId('preview-command').value = data.preview?.command ?? ''; byId('preview-url').value = data.preview?.url ?? '' }
      if (search.value.trim()) filterRoom()
    },
    roomChanged() { stopEdit(); byId('files-tree').replaceChildren(); byId('file-view').hidden = true; fileOpen = null; gitLoaded = false; foldersDirty = contextDirty = previewDirty = false },
    lock(locked) {
      for (const id of ['workspace-save', 'workspace-default', 'folder-pick', 'isolation', 'context-save', 'schedule-save']) byId(id).disabled = locked
    },
  }
}

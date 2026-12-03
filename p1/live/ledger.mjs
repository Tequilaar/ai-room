// The ledger: one SQLite file per room, append only, opened by one writer at a time, and the rules every
// record must meet when it is written and when the room is read back (apply). See room.mjs for the room itself.
import { constants, closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { normalizeScene } from './scenes.mjs'
import { folderLimit } from './folders.mjs'
import { normalizeContext, summaryLimit } from './summary.mjs'
import { normalizeSchedule, scheduleLimit } from './schedules.mjs'
import { normalizeTrigger, triggerLimit } from './triggers.mjs'
import { seats, bySeat, followingSeat, rolePresets, defaultRoles, validOrder, validParts, defaultRouter, isPass, accessLevels, askingSeats, approvalTimeoutMs, quotaCodes, foldersOf, sameAccess, desktopMemorySeats, verifyModes, suggestSeats, verdictWords, consensusRounds, consensusLimit, planIn, stanceIn, validDeliberation, deliberationStates, noUsage, addUsage, fileSets, revertKey, names, mentionLimit, aliasPattern, seatOf, mentionsIn, addressedSeat, reviewStages, memoryLimit, validNote, notesIn, reviewStage, validReview, validRequest, distinctMembers, validMembers, active, canAskAnotherSeat, textValue, equalChoice, choiceOf, choiceFields, verifiedSource, sourcesOf, statedSource, bothStated, modelConfirmed, routeFacts, refsEqual, replyCopyValid, error, blocked } from './room-rules.mjs'

// The ledger is kept in SQLite's write-ahead mode, so other local programs (Pacer Plus, sqlite3) can read it
// while the room is open. That there is only one writer is kept by a lock held on a small file beside it.
export function openLedger(directory, mode) {
  mkdirSync(directory, { mode: 0o700, recursive: true })
  if (!lstatSync(directory).isDirectory()) throw error('房间目录不可用。', 503)
  const file = resolve(directory, 'room.sqlite')
  const lockFile = resolve(directory, 'room.lock')
  // SQLite also stores journals in this directory. Create the files privately.
  for (const path of [lockFile, file]) {
    closeSync(openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600))
    if (!lstatSync(path).isFile()) throw error('房间账本不可用。', 503)
  }
  const taken = cause => cause?.errcode === 5 || cause?.errcode === 6
  const lock = new DatabaseSync(lockFile)
  try {
    lock.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS holder(id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER, since TEXT);')
    lock.prepare('INSERT OR REPLACE INTO holder VALUES(1,?,?)').run(process.pid, new Date().toISOString())
    lock.exec('COMMIT')
  } catch (cause) {
    lock.close()
    if (taken(cause)) throw error('此房间已有写入进程。')
    throw cause
  }
  let db
  try {
    db = new DatabaseSync(file)
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;')
    db.exec('CREATE TABLE IF NOT EXISTS room (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, mode TEXT NOT NULL); CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, body TEXT NOT NULL);')
    db.prepare('INSERT OR IGNORE INTO room VALUES(1,1,?)').run(mode)
    const header = db.prepare('SELECT version, mode FROM room WHERE id=1').get()
    if (header.version !== 1 || header.mode !== mode) throw error('账本版本或运行模式不一致，已停止。')
    db.exec('COMMIT')
    return { db, lock }
  } catch (cause) {
    try { db?.close() } catch {}
    lock.close()
    // A room opened by an older build still holds the ledger itself.
    if (taken(cause)) throw error('此房间已有写入进程。')
    throw cause
  }
}

// Both startup and local commands project state from the same immutable ledger.
export function apply(view, event, mode) {
  const { kind, seat, opId, taskId } = event
  if (kind === 'receipt' && seats.includes(seat)) addUsage(view.usage[seat], seat, event.route)
  if (event.seq !== view.events.length + 1 || event.event_id !== 'evt-'+event.seq || event.task_id !== taskId || !textValue(event.text)) throw error('账本事件不连续或正文无效。', 503)
  if (kind === 'message') {
    if (taskId !== null || opId !== null || seat !== null || event.actor !== 'yan') throw error('房间发言错误关联了席位或任务。',503)
  } else if (kind === 'selection') {
    if (!seats.includes(seat) || !textValue(event.selection?.model) || !textValue(event.selection?.effort)) throw error('席位选择记录无效。', 503)
    view.selections[seat] = choiceOf(event.selection)
  } else if (kind === 'session') {
    // Marks that this seat's next turn starts a new native session instead of continuing the last one.
    if (!seats.includes(seat) || taskId !== null || opId !== null) throw error('会话记录无效。', 503)
  } else if (kind === 'auto') {
    // Per seat: does it take part, unprompted, when Yan says something in the room?
    if (!seats.includes(seat) || typeof event.enabled !== 'boolean' || taskId !== null) throw error('主动发言设置记录无效。', 503)
    view.auto[seat] = event.enabled
  } else if (kind === 'access') {
    if (!seats.includes(seat) || !accessLevels.includes(event.level) || taskId !== null) throw error('席位权限记录无效。', 503)
    view.access[seat] = event.level
  } else if (kind === 'workspace') {
    if (taskId !== null || !textValue(event.path) || !event.path.startsWith('/')) throw error('工作文件夹记录无效。', 503)
    view.folders = event.byDefault ? [] : [event.path]
  } else if (kind === 'folders') {
    // The room's folders, main one first. Empty: the room's own default folder.
    if (taskId !== null || !Array.isArray(event.list) || event.list.length > folderLimit || !event.list.every(path => textValue(path) && path.startsWith('/'))) throw error('文件夹记录无效。', 503)
    view.folders = [...event.list]
  } else if (kind === 'reverted') {
    // One file of one turn put back as it was before that turn.
    const source = view.events.find(e => e.event_id === event.ref)
    const set = fileSets(source?.files).find(item => item.workspace === event.folder)
    if (taskId !== null || !set?.changed.some(file => file.path === event.path) || view.reverted.includes(revertKey(event.ref, event.folder, event.path)) || view.undone.includes(event.ref)) throw error('单个文件的撤销记录无效。', 503)
    view.reverted.push(revertKey(event.ref, event.folder, event.path))
  } else if (kind === 'revised') {
    // Yan rewrote a message of theirs; the new version follows as its own request.
    const source = view.events.find(e => e.event_id === event.ref)
    if (taskId !== null || !source || !['original', 'message'].includes(source.kind) || source.actor !== 'yan' || view.revised.includes(event.ref)) throw error('改写记录无效。', 503)
    view.revised.push(event.ref)
  } else if (kind === 'context') {
    const config = normalizeContext(event)
    if (taskId !== null || !config || !seats.includes(event.by?.seat) || !textValue(event.by?.model) || !textValue(event.by?.effort)) throw error('上下文设置记录无效。', 503)
    view.context = config
    view.summarizer = { seat: event.by.seat, model: event.by.model, effort: event.by.effort }
  } else if (kind === 'summary') {
    if (taskId !== null || !Number.isInteger(event.upTo) || event.upTo < 1 || event.upTo >= event.seq || (view.summary && event.upTo <= view.summary.upTo) ||
        !textValue(event.summary) || event.summary.length > summaryLimit) throw error('房间摘要记录无效。', 503)
    view.summary = { upTo: event.upTo, text: event.summary, by: event.by ?? null, seq: event.seq, at: event.at ?? null }
  } else if (kind === 'schedules') {
    if (taskId !== null || !Array.isArray(event.list) || event.list.length > scheduleLimit) throw error('定时任务记录无效。', 503)
    const list = event.list.map(item => ({ ...normalizeSchedule(item), created: item.created ?? null }))
    if (list.some(item => !item.id)) throw error('定时任务记录无效。', 503)
    view.schedules = list
  } else if (kind === 'scheduled') {
    if (taskId !== null || typeof event.ref !== 'string') throw error('定时运行记录无效。', 503)
  } else if (kind === 'isolation') {
    if (taskId !== null || !['none', 'worktree'].includes(event.mode)) throw error('隔离设置记录无效。', 503)
    view.isolation = event.mode
  } else if (kind === 'worktree') {
    // A task's own git worktree: created when the task first writes, then merged, dropped or kept by Yan.
    if (taskId !== null || !textValue(event.task) || !['created', 'merged', 'discarded', 'kept'].includes(event.action)) throw error('worktree 记录无效。', 503)
    if (event.action === 'created') {
      if (view.worktrees[event.task] || !textValue(event.path) || !textValue(event.branch) || !textValue(event.base) || !textValue(event.folder)) throw error('worktree 记录无效。', 503)
      view.worktrees[event.task] = { task: event.task, path: event.path, branch: event.branch, base: event.base, baseBranch: event.baseBranch ?? null, folder: event.folder, state: 'created', seq: event.seq }
    } else {
      if (view.worktrees[event.task]?.state !== 'created') throw error('worktree 记录无效。', 503)
      view.worktrees[event.task].state = event.action
    }
  } else if (kind === 'preview') {
    if (taskId !== null || typeof event.command !== 'string' || event.command.length > 1000 || typeof event.url !== 'string' || event.url.length > 300) throw error('预览设置记录无效。', 503)
    view.preview = { command: event.command, url: event.url }
  } else if (kind === 'plan_dropped') {
    if (taskId !== null || typeof event.ref !== 'string') throw error('计划记录无效。', 503)
  } else if (kind === 'roles') {
    if (taskId !== null || !validOrder(event.order) || !validParts(event.parts)) throw error('分工记录无效。', 503)
    view.roles = { preset: typeof event.preset === 'string' ? event.preset : 'custom', order: [...event.order], parts: { ...event.parts } }
  } else if (kind === 'router') {
    if (taskId !== null || !seats.includes(event.seat) || !textValue(event.model) || !textValue(event.effort)) throw error('自动分派设置记录无效。', 503)
    view.router = { seat: event.seat, model: event.model, effort: event.effort }
  } else if (kind === 'routed') {
    if (taskId !== null) throw error('分派记录无效。', 503)
  } else if (kind === 'memory') {
    // The room's long-lived notes: decisions and rules every seat should keep in mind.
    if (taskId !== null || opId !== null) throw error('房间记忆记录无效。', 503)
    if (event.action === 'add') {
      if (!validNote(event.note) || !(event.by === 'yan' || seats.includes(event.by))) throw error('房间记忆记录无效。', 503)
      view.memory.push({ id: event.event_id, note: event.note, by: event.by, seq: event.seq, at: event.at ?? null })
    } else if (event.action === 'remove') {
      const index = view.memory.findIndex(item => item.id === event.ref)
      if (index < 0) throw error('删除的房间记忆不存在。', 503)
      view.memory.splice(index, 1)
    } else throw error('房间记忆记录无效。', 503)
  } else if (kind === 'scene') {
    // Switching scenes: how the room answers, who takes part, each seat's part and persona.
    const scene = normalizeScene(event.scene)
    if (taskId !== null || !scene) throw error('情景记录无效。', 503)
    view.scene = scene
    view.roles = { preset: 'scene:' + scene.id, order: [...scene.order], parts: { ...scene.parts } }
  } else if (kind === 'chair') {
    if (taskId !== null || (event.chair !== null && !seats.includes(event.chair))) throw error('评审主席设置记录无效。', 503)
    view.chair = event.chair
  } else if (kind === 'fallback') {
    if (taskId !== null || typeof event.enabled !== 'boolean') throw error('转交设置记录无效。', 503)
    view.fallback = event.enabled
  } else if (['approval', 'approval_result', 'steered', 'handover'].includes(kind)) {
    // Approvals asked and answered while a seat was replying, and words Yan added mid-reply. Room-level records.
    if (taskId !== null || opId !== null) throw error('审批或补充记录无效。', 503)
  } else if (kind === 'undone') {
    const source = view.events.find(e => e.event_id === event.ref)
    if (taskId !== null || !source?.files?.changed?.length || view.undone.includes(event.ref)) throw error('撤销记录无效。', 503)
    view.undone.push(event.ref)
  } else if (kind === 'exported') {
    if (taskId !== null || !textValue(event.path)) throw error('导出记录无效。', 503)
  } else if (kind === 'mentions') {
    if (taskId !== null || typeof event.enabled !== 'boolean') throw error('互相点名设置记录无效。', 503)
    view.mentions = event.enabled
  } else if (kind === 'web') {
    // Per seat: may it use its client's own web search and page reading?
    if (!seats.includes(seat) || typeof event.enabled !== 'boolean' || taskId !== null) throw error('联网设置记录无效。', 503)
    view.web[seat] = event.enabled
  } else if (kind === 'desktopmemory') {
    // Per seat: does it bring Yan's memory from its own desktop app?
    if (!desktopMemorySeats.includes(seat) || typeof event.enabled !== 'boolean' || taskId !== null) throw error('桌面端记忆设置记录无效。', 503)
    view.desktopMemory[seat] = event.enabled
  } else if (kind === 'autoresume') {
    if (taskId !== null || typeof event.enabled !== 'boolean') throw error('排队续跑设置记录无效。', 503)
    view.autoResume = event.enabled
  } else if (kind === 'triggers') {
    if (taskId !== null || !Array.isArray(event.list) || event.list.length > triggerLimit) throw error('事件触发记录无效。', 503)
    const list = event.list.map(item => normalizeTrigger(item))
    if (list.some(item => !item)) throw error('事件触发记录无效。', 503)
    view.triggers = list
  } else if (kind === 'triggered') {
    if (taskId !== null || typeof event.ref !== 'string') throw error('事件触发的运行记录无效。', 503)
  } else if (kind === 'consensus') {
    // Where a deliberation stands: settled, stuck, adopted by Yan, set aside, sent to be done, or taken up again.
    if (taskId !== null || !textValue(event.ref) || !deliberationStates.includes(event.state) || !view.events.some(e => e.kind === 'original' && e.taskId === event.ref && e.consensus)) {
      throw error('商议记录无效。', 503)
    }
    view.deliberations[event.ref] = { state: event.state, seq: event.seq }
  } else if (kind === 'suggestmode') {
    // Which seat, if any, predicts Yan's next message after it replies.
    if (taskId !== null || !(event.by === null || suggestSeats.includes(event.by))) throw error('预测设置记录无效。', 503)
    view.suggest = event.by
  } else if (kind === 'verifymode') {
    if (taskId !== null || !verifyModes.includes(event.mode)) throw error('验收设置记录无效。', 503)
    view.verify = event.mode
  } else if (kind === 'verified') {
    // Another seat's verdict on a finished task.
    if (taskId !== null || !textValue(event.ref) || !Object.hasOwn(verdictWords, event.verdict) || !seats.includes(event.by)) throw error('验收记录无效。', 503)
    view.verdicts[event.ref] = { state: event.verdict, by: event.by, seq: event.seq, task: event.about ?? null, reply: event.reply ?? null }
  } else if (kind === 'requeued') {
    const index = view.queue.findIndex(entry => entry.id === event.queueRef)
    if (taskId !== null || index < 0) throw error('调整排队的记录无效。', 503)
    view.queue.unshift(...view.queue.splice(index, 1))
  } else if (kind === 'notice') {
    if (taskId !== null || opId !== null) throw error('房间提示记录无效。', 503)
  } else if (kind === 'queued') {
    if (taskId !== null || !validRequest(event.request) || !Number.isInteger(event.hop) || event.hop < 0) throw error('排队记录无效。', 503)
    const entry = { id: event.event_id, request: structuredClone(event.request), hop: event.hop,
      ...(event.mentionedBy ? { mentionedBy: structuredClone(event.mentionedBy) } : {}) }
    if (event.front) view.queue.unshift(entry)
    else view.queue.push(entry)
  } else if (kind === 'unqueued') {
    const index = view.queue.findIndex(entry => entry.id === event.queueRef)
    if (taskId !== null || index < 0) throw error('取消排队的记录无效。', 503)
    view.queue.splice(index, 1)
  } else if (kind === 'credits') {
    // Per seat: may the provider go on with paid credits once the plan's included quota is used up?
    if (!seats.includes(seat) || typeof event.allow !== 'boolean' || taskId !== null) throw error('额度设置记录无效。', 503)
    view.credits[seat] = event.allow
  } else if (kind === 'original') {
    const single = event.scope === 'single'
    const round = event.scope === 'round'
    const review = event.scope === 'review'
    const chat = event.scope === 'chat'
    const previous = view.task
    if (event.fromQueue !== undefined) {
      const index = view.queue.findIndex(entry => entry.id === event.fromQueue)
      const queued = view.queue[index]
      const type = single ? 'ask' : round ? 'round' : review ? 'review' : chat ? 'chat' : 'start'
      if (!queued || queued.request.type !== type || queued.request.text !== event.text || (single && queued.request.seat !== seat)) {
        throw error('排队任务与开始记录不符。', 503)
      }
      view.queue.splice(index, 1)
    }
    if (event.hop !== undefined && (!Number.isInteger(event.hop) || event.hop < 0 || event.hop > mentionLimit)) throw error('点名跳数无效。', 503)
    if (event.consensus !== undefined && (!round || !validDeliberation(event.consensus, taskId))) throw error('商议轮次记录无效。', 503)
    const separateAsk = single && canAskAnotherSeat(previous,seat) && event.afterBlockedTask === previous.id
    if ((active(previous) && !separateAsk) || (event.afterBlockedTask && !separateAsk) ||
        !textValue(taskId) || (single ? !seats.includes(seat) : round ? !validMembers(event.members, seat)
          : review ? !validReview(event) || seat !== (event.stage === 'chair' ? event.chair : event.members[0])
          : chat ? !distinctMembers(event.members) || seat !== event.members[0]
          : event.scope !== undefined || seat !== (event.order ?? seats)[0] || (event.order !== undefined && !validOrder(event.order)))) {
      throw error('账本任务顺序无效。', 503)
    }
    view.task = { id: taskId, state: 'ready', seat, opId: null, reason: '', ...(single ? {scope:'single'} : {}), ...(event.plan === true ? {plan:true} : {}),
      ...(!single && !round && event.order ? {order:[...event.order]} : {}),
      ...(round ? {scope:'round', members:[...event.members], ...(event.chat ? {chat:true} : {}), ...(event.consensus ? {consensus:{ ...event.consensus }} : {})} : {}), hop: event.hop ?? 0,
      ...(chat ? {scope:'chat', members:[...event.members], ops:{}} : {}),
      ...(review ? {scope:'review', stage:event.stage, members:[...event.members], chair:event.chair,
        ...(event.reviewOf ? {reviewOf:event.reviewOf, labels:{ ...event.labels }} : {}), ...(event.judgedIn ? {judgedIn:event.judgedIn} : {})} : {}),
      ...(event.mentionedBy ? {mentionedBy:{ seat:event.mentionedBy.seat, eventId:event.mentionedBy.eventId }} : {}),
      ...(Array.isArray(event.tried) ? {tried:event.tried.filter(name => seats.includes(name))} : {}),
      ...(textValue(event.verifies) ? {verifies:event.verifies} : {}),
      ...(separateAsk && previous.scope !== 'single' ? {returnTo:previous} : {}) }
  } else if (view.task?.scope === 'chat' && active(view.task) && taskId === view.task.id) {
    // A chat where every member answers at once: each seat has its own operation inside the one task.
    const task = view.task
    const op = seat ? task.ops[seat] : null
    switch (kind) {
      case 'dispatch':
        if (!task.members.includes(seat) || op || !['ready', 'running'].includes(task.state) || opId !== taskId + '/' + seat ||
            !equalChoice(event.selection, view.selections[seat])) throw error('派发记录无效。', 503)
        if (mode === 'local' && (!textValue(event.nativeSessionId) || !bothStated(event.selectionEvidence))) throw error('缺少发送进程的型号或档位依据。',503)
        task.ops[seat] = { opId, state: 'running' }
        task.state = 'running'
        break
      case 'skipped':
        if (!task.members.includes(seat) || op || !['ready', 'running'].includes(task.state)) throw error('跳过记录无效。', 503)
        task.ops[seat] = { opId: null, state: 'skipped' }
        break
      case 'artifact':
      case 'receipt': {
        const dispatch = view.events.findLast(e => e.kind === 'dispatch' && e.opId === opId)
        if (!op || op.opId !== opId || op.state !== 'running' || !dispatch || !equalChoice(event.selection, dispatch.selection) ||
            !textValue(event.nativeSessionId) || (dispatch.nativeSessionId && event.nativeSessionId !== dispatch.nativeSessionId) ||
            (mode === 'local' && !modelConfirmed(event.selectionEvidence))) throw error('回执或产物与派发记录不符。', 503)
        if (kind === 'artifact') {
          if (view.events.findLast(e => e.opId === opId) !== dispatch || !refsEqual(event.refs, dispatch.refs) || !replyCopyValid(event)) throw error('产物记录或原文引用不一致。', 503)
        } else {
          const artifact = view.events.at(-1)
          if (artifact?.kind !== 'artifact' || artifact.opId !== opId || !refsEqual(event.refs, [dispatch.event_id, artifact.event_id])) throw error('回执未关联对应的产物。', 503)
          op.state = 'done'
        }
        break
      }
      case 'interrupted':
        // Without an operation the whole chat stops (pause, closing); with one, only that seat's answer is void.
        if (opId === null) Object.assign(task, { state: 'interrupted_needs_review', reason: event.text })
        else if (!op || op.opId !== opId || op.state !== 'running') throw error('中断记录的操作编号不符。', 503)
        else Object.assign(op, { state: 'failed', reason: event.text })
        break
      case 'complete':
        if (!task.members.every(name => task.ops[name] && task.ops[name].state !== 'running')) throw error('群聊还有席位没回完。', 503)
        task.state = 'completed'
        break
      case 'abort':
        Object.assign(task, { state: 'aborted', reason: event.text }); break
      default: throw error('群聊里不支持这个记录。', 503)
    }
  } else {
    if (!active(view.task) || taskId !== view.task.id || seat !== view.task.seat) throw error('账本事件与活跃任务不符。', 503)
    const task = view.task
    switch (kind) {
      case 'dispatch':
        if (task.state !== 'ready' || opId !== taskId + '/' + seat || !equalChoice(event.selection, view.selections[seat])) throw error('派发记录无效。', 503)
        if (mode === 'local' && (!textValue(event.nativeSessionId) || !bothStated(event.selectionEvidence))) throw error('缺少发送进程的型号或档位依据。',503)
        Object.assign(task, { state: 'running', opId, reason: '' })
        break
      case 'blocked':
        if (task.opId) throw error('已提交的操作不能标为未发送。', 503)
        Object.assign(task, { state: 'blocked', reason: event.text }); break
      case 'interrupted':
        if (opId !== task.opId) throw error('中断记录的操作编号不符。', 503)
        Object.assign(task, { state: 'interrupted_needs_review', reason: event.text }); break
      case 'resume':
        if (task.opId || !['blocked', 'interrupted_needs_review'].includes(task.state)) throw error('缺少继续执行的依据。', 503)
        Object.assign(task, { state: 'ready', reason: '' }); break
      case 'artifact':
      case 'receipt': {
        const dispatch = view.events.findLast(e => e.kind === 'dispatch' && e.opId === opId)
        if (task.state !== 'running' || task.opId !== opId || !dispatch || !equalChoice(event.selection,dispatch.selection) ||
            !textValue(event.nativeSessionId) || (dispatch.nativeSessionId && event.nativeSessionId !== dispatch.nativeSessionId) ||
            (mode === 'local' && !modelConfirmed(event.selectionEvidence))) throw error('回执或产物与派发记录不符。', 503)
        if (kind === 'artifact') {
          const previous = view.events.findLast(e => e.opId === opId)
          if (previous !== dispatch || !refsEqual(event.refs,dispatch.refs) || !replyCopyValid(event)) throw error('产物记录或原文引用不一致。',503)
        } else {
          const artifact = view.events.at(-1)
          if (artifact?.kind !== 'artifact' || artifact.opId !== opId || artifact.nativeSessionId !== event.nativeSessionId ||
              !refsEqual(event.refs,[dispatch.event_id,artifact.event_id]) ||
              choiceFields.some(key => artifact.selectionEvidence?.[key] !== event.selectionEvidence?.[key])) {
            throw error('回执未关联对应的产物、会话或选择依据。',503)
          }
        }
        break
      }
      case 'handoff':
      case 'complete': {
        const receipt = view.events.at(-1)
        if (task.state !== 'running' || opId !== task.opId || receipt?.kind !== 'receipt' || receipt.opId !== opId ||
            !refsEqual(event.refs,[receipt.event_id]) || !refsEqual(event.handoff_refs,[receipt.refs[1]])) throw error('缺少对应回执。', 503)
        const nextSeat = followingSeat(task)
        if (kind === 'handoff' && nextSeat === event.toSeat) Object.assign(task, { state: 'ready', seat: nextSeat, opId: null })
        else if (kind === 'complete' && (!nextSeat || (event.early === true && !task.scope))) Object.assign(task, { state: 'completed', opId: null })
        else throw error('交接顺序无效。', 503)
        break
      }
      case 'skipped': {
        // A seat that cannot take part in a discussion round is passed over; nothing was sent to it.
        if (!(task.scope === 'round' || (task.scope === 'review' && task.stage !== 'chair')) || task.state !== 'ready' || task.opId) throw error('跳过记录无效。', 503)
        const nextSeat = followingSeat(task)
        if (nextSeat) task.seat = nextSeat
        else Object.assign(task, { state: 'completed' })
        break
      }
      case 'substituted': {
        // A relay seat out of quota is replaced, before anything was sent, by a seat not yet in this relay.
        const order = task.order ?? seats
        if (task.scope || task.state !== 'blocked' || task.opId || !seats.includes(event.to) || order.includes(event.to) || !textValue(event.part)) {
          throw error('接替记录无效。', 503)
        }
        task.order = order.map(name => name === seat ? event.to : name)
        task.parts = { ...(task.parts ?? {}), [event.to]: event.part }
        Object.assign(task, { seat: event.to, state: 'ready', reason: '' })
        break
      }
      case 'abort':
        Object.assign(task, { state: 'aborted', reason: event.text }); break
      default: throw error('账本包含不支持的事件。', 503)
    }
    // A standalone question may run while the relay is waiting before a send.
    // Return to that same waiting stage, without scheduling it, when the question ends.
    if (task.returnTo && ['blocked','completed','aborted'].includes(task.state)) view.task = task.returnTo
  }
  view.events.push(event)
}

import { createHash, randomUUID } from 'node:crypto'
import { constants, closeSync, lstatSync, mkdirSync, openSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSnapshots } from './snapshots.mjs'
import { defaultScene, normalizeScene, sceneModes } from './scenes.mjs'

const seats = ['neon', 'claude', 'codex']
const bySeat = (value) => Object.fromEntries(seats.map(seat => [seat, value]))
// single: one named seat. round: a discussion among the seats that take part on their own, in seat order.
// Otherwise the three-seat relay.
const followingSeat = task => task.scope === 'single' || (task.scope === 'review' && task.stage === 'chair') ? undefined
  : task.scope === 'round' || task.scope === 'review' ? task.members[task.members.indexOf(task.seat) + 1]
  : (task.order ?? seats)[(task.order ?? seats).indexOf(task.seat) + 1]

// Who does what in a relay. Each preset follows a pairing people commonly use with these three agents;
// the order is the relay order and every seat's part is editable.
export const rolePresets = Object.freeze({
  'plan-build-review': { label: '需求 → 执行 → 验收', order: ['neon', 'claude', 'codex'],
    parts: { neon: '整理需求：把任务原文整理成清晰的要求清单，不要替后面的席位完成任务', claude: '执行：根据任务原文和前面整理出的要求，完成任务本身', codex: '验收：逐条核对前面的产物是否满足任务原文和要求，指出问题并给出结论' } },
  'architect-build-review': { label: '架构 → 实现 → 审查', order: ['claude', 'codex', 'neon'],
    parts: { claude: '架构：给出方案、拆分步骤和关键取舍，不写完整实现', codex: '实现：按前面的方案完成实现，说明改了什么', neon: '审查：从需求、边界情况和可维护性审查实现，列出必须修改的问题' } },
  'build-cross-review': { label: '实现 → 交叉审查', order: ['codex', 'claude', 'neon'],
    parts: { codex: '实现：直接完成任务', claude: '代码审查：找出缺陷、风险和遗漏，按严重程度排列', neon: '补漏：补充测试思路和文档要点，给出最终结论' } },
  'research-write-check': { label: '调研 → 写作 → 核对', order: ['neon', 'claude', 'codex'],
    parts: { neon: '调研：收集和整理与任务相关的事实、资料与不同观点，注明不确定之处', claude: '写作：基于调研写出成稿', codex: '核对：检查事实、数字和逻辑是否站得住，列出需要改的地方' } },
  'design-build-test': { label: '设计 → 实现 → 测试', order: ['neon', 'claude', 'codex'],
    parts: { neon: '设计：给出界面、交互或结构设计，说明理由', claude: '实现：按设计完成实现', codex: '测试：设计测试用例并逐项检查实现，给出是否通过' } },
  'pair': { label: '两席：执行 → 审查', order: ['claude', 'codex'],
    parts: { claude: '执行：完成任务本身', codex: '审查：检查前面的结果并指出问题', neon: '（不参与接力）' } },
})
export const defaultRoles = Object.freeze({ preset: 'plan-build-review', order: rolePresets['plan-build-review'].order, parts: rolePresets['plan-build-review'].parts })
const validOrder = order => Array.isArray(order) && order.length >= 2 && order.length <= 3 && new Set(order).size === order.length && order.every(seat => seats.includes(seat))
const validParts = parts => parts && seats.every(seat => typeof parts[seat] === 'string' && parts[seat].trim() && parts[seat].length <= 200)
// The small model that routes a message nobody was named in.
export const defaultRouter = Object.freeze({ seat: 'claude', model: 'claude-haiku-5-5', effort: 'low' })
// In a discussion round a seat may answer only PASS: it has nothing to add.
export const isPass = text => typeof text === 'string' && /^[\s`*"'“”「」【】（）()]*pass[\s`*"'“”「」【】（）().。!！]*$/i.test(text)
// What a seat may do besides answering in text, inside the room's working folder.
// 'ask': may read, write and run commands in the folder, but edits and commands wait for Yan's approval.
export const accessLevels = Object.freeze(['text', 'read', 'ask', 'write'])
// Seats whose official client stops and asks the room before a step: Claude (can_use_tool), Codex (approval
// requests) and Neon (a PreToolUse hook in its private home).
export const askingSeats = Object.freeze(['neon', 'claude', 'codex'])
const approvalTimeoutMs = 10 * 60 * 1000
// Codes a seat reports when it stopped before sending because its plan quota is used up.
export const quotaCodes = Object.freeze(['claude_quota_full', 'codex_limit_reached', 'neon_quota_empty'])
const sameAccess = (a, b) => (a?.level ?? 'text') === (b?.level ?? 'text') && (a?.workspace ?? null) === (b?.workspace ?? null)
const names = { neon: '基米氖', claude: 'Claude', codex: 'Codex' }
// Seat-to-seat hand-offs: a reply line that starts with @name (outside code) asks that seat next.
export const mentionLimit = 3
// Other names a seat answers to (display names chosen by Yan), as { seat: [names] }.
const aliasPattern = aliases => ['基米氖', 'neon', 'gemini', 'claude', 'codex',
  ...Object.values(aliases ?? {}).flat().filter(name => typeof name === 'string' && name)]
  .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length).join('|')
const seatOf = (word, aliases) => {
  const lower = word.toLowerCase()
  for (const [seat, list] of Object.entries(aliases ?? {})) if ((list ?? []).some(name => name.toLowerCase() === lower)) return seat
  return lower === 'claude' ? 'claude' : lower === 'codex' ? 'codex' : ['基米氖', 'neon', 'gemini'].includes(lower) ? 'neon' : null
}
export function mentionsIn(text, self, aliases) {
  const found = []
  let fence = false
  const pattern = new RegExp('^[@＠]\\s*(' + aliasPattern(aliases) + ')(?![A-Za-z0-9_])', 'i')
  for (const raw of String(text ?? '').split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) { fence = !fence; continue }
    if (fence) continue
    const line = raw.replace(/^\s*(?:>\s*|[-*+]\s+|\d+[.)]\s+)*/, '').trim()
    const match = pattern.exec(line)
    if (!match) continue
    const seat = seatOf(match[1], aliases)
    if (!seat || seat === self || found.some(item => item.seat === seat)) continue
    found.push({ seat, line: line.slice(0, 2000) })
    if (found.length >= 2) break
  }
  return found
}
// The seat a message opens with, as in "@Claude 看一下" (display names count too), or null.
export function addressedSeat(text, aliases) {
  const match = new RegExp('^\\s*[@＠]\\s*(' + aliasPattern(aliases) + ')(?![A-Za-z0-9_])', 'i').exec(String(text ?? ''))
  return match ? seatOf(match[1], aliases) : null
}
export const reviewStages = Object.freeze({ answer: '各自回答', judge: '匿名互评', chair: '主席汇总' })
// A seat adds to the room's memory with a line of its own that starts with 记住： (outside code).
export const memoryLimit = 300
const validNote = note => textValue(note) && note.trim().length <= memoryLimit && !/[\x00-\x1f\x7f]/.test(note)
export function notesIn(text) {
  const found = []
  let fence = false
  for (const raw of String(text ?? '').split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) { fence = !fence; continue }
    if (fence) continue
    const match = /^\s*(?:[-*+]\s+|>\s*)?(?:\*\*)?(?:记住[:：]|【记住】)(?:\*\*)?\s*(.+)$/.exec(raw)
    if (!match) continue
    const note = match[1].replace(/\*\*$/, '').trim().slice(0, memoryLimit)
    if (validNote(note) && !found.includes(note)) found.push(note)
    if (found.length >= 3) break
  }
  return found
}
const reviewStage = name => ['answer', 'judge', 'chair'].includes(name)
const validReview = request => reviewStage(request.stage) && seats.includes(request.chair) && Array.isArray(request.members) &&
  request.members.length >= 2 && new Set(request.members).size === request.members.length && request.members.every(seat => seats.includes(seat)) &&
  (request.stage === 'answer' || (textValue(request.reviewOf) && request.labels && typeof request.labels === 'object')) &&
  (request.stage !== 'chair' || textValue(request.judgedIn))
const validRequest = request => request && textValue(request.text) && (
  (request.type === 'ask' && seats.includes(request.seat)) || request.type === 'start' || (request.type === 'review' && validReview(request)) ||
  (request.type === 'chat' && distinctMembers(request.members)) ||
  (request.type === 'round' && validMembers(request.members, request.members?.[0])))
const distinctMembers = members => Array.isArray(members) && members.length > 0 && new Set(members).size === members.length && members.every(seat => seats.includes(seat))
const validMembers = (members, first) => Array.isArray(members) && members.length > 0 && members[0] === first &&
  members.every((seat, i) => seats.includes(seat) && (i === 0 || seats.indexOf(members[i - 1]) < seats.indexOf(seat)))
const active = task => task && !['completed', 'aborted'].includes(task.state)
const canAskAnotherSeat = (task, seat) => task?.state === 'blocked' && !task.opId && task.seat !== seat
const textValue = value => typeof value === 'string' && value.trim().length > 0
const equalChoice = (a, b) => a && b && a.model === b.model && a.effort === b.effort
const choiceOf = value => ({ model: value.model, effort: value.effort })
const choiceFields = ['model', 'effort']
const verifiedSource = source => source === 'session' || source === 'response'
const sourcesOf = sources => Object.fromEntries(choiceFields.map(key => [
  key, ['response','session','request'].includes(sources?.[key]) ? sources[key] : 'unknown',
]))
const statedSource = source => source === 'request' || verifiedSource(source)
// Before a send, both fields must at least be stated on the request to the official client.
const bothStated = sources => choiceFields.every(key => statedSource(sources?.[key]))
// After a send, the provider itself must report the answering model. Effort may stay as requested.
const modelConfirmed = sources => verifiedSource(sources?.model) && statedSource(sources?.effort)
const routeFacts = route => {
  if (!route || typeof route !== 'object' || Array.isArray(route)) return null
  const entries = Object.entries(route).filter(([key, value]) => key.length <= 40 &&
    (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= 80)))
  return entries.length && entries.length <= 16 ? Object.fromEntries(entries) : null
}
const refsEqual = (a,b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v,i) => v === b[i])

const error = (message, status = 409) => Object.assign(new Error(message), { status, statusCode: status })
const blocked = (seat, code, reason) => ({ provider: seat, state: 'blocked', code, reason, facts: {} })

function openLedger(directory, mode) {
  mkdirSync(directory, { mode: 0o700, recursive: true })
  if (!lstatSync(directory).isDirectory()) throw error('房间目录不可用。', 503)
  const file = resolve(directory, 'room.sqlite')
  // SQLite also stores journals in this directory. Create the database privately.
  const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  closeSync(fd)
  if (!lstatSync(file).isFile()) throw error('房间账本不可用。', 503)
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE;')
    db.exec('CREATE TABLE IF NOT EXISTS room (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, mode TEXT NOT NULL); CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, body TEXT NOT NULL);')
    db.prepare('INSERT OR IGNORE INTO room VALUES(1,1,?)').run(mode)
    const header = db.prepare('SELECT version, mode FROM room WHERE id=1').get()
    if (header.version !== 1 || header.mode !== mode) throw error('账本版本或运行模式不一致，已停止。')
    db.exec('COMMIT')
    return db
  } catch (cause) {
    db.close()
    if (cause.errcode === 5 || cause.errcode === 6) throw error('此房间已有写入进程。')
    throw cause
  }
}

// Both startup and local commands project state from the same immutable ledger.
function apply(view, event, mode) {
  const { kind, seat, opId, taskId } = event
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
    view.workspace = event.byDefault ? null : event.path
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
    const separateAsk = single && canAskAnotherSeat(previous,seat) && event.afterBlockedTask === previous.id
    if ((active(previous) && !separateAsk) || (event.afterBlockedTask && !separateAsk) ||
        !textValue(taskId) || (single ? !seats.includes(seat) : round ? !validMembers(event.members, seat)
          : review ? !validReview(event) || seat !== (event.stage === 'chair' ? event.chair : event.members[0])
          : chat ? !distinctMembers(event.members) || seat !== event.members[0]
          : event.scope !== undefined || seat !== (event.order ?? seats)[0] || (event.order !== undefined && !validOrder(event.order)))) {
      throw error('账本任务顺序无效。', 503)
    }
    view.task = { id: taskId, state: 'ready', seat, opId: null, reason: '', ...(single ? {scope:'single'} : {}),
      ...(!single && !round && event.order ? {order:[...event.order]} : {}),
      ...(round ? {scope:'round', members:[...event.members], ...(event.chat ? {chat:true} : {})} : {}), hop: event.hop ?? 0,
      ...(chat ? {scope:'chat', members:[...event.members], ops:{}} : {}),
      ...(review ? {scope:'review', stage:event.stage, members:[...event.members], chair:event.chair,
        ...(event.reviewOf ? {reviewOf:event.reviewOf, labels:{ ...event.labels }} : {}), ...(event.judgedIn ? {judgedIn:event.judgedIn} : {})} : {}),
      ...(event.mentionedBy ? {mentionedBy:{ seat:event.mentionedBy.seat, eventId:event.mentionedBy.eventId }} : {}),
      ...(Array.isArray(event.tried) ? {tried:event.tried.filter(name => seats.includes(name))} : {}),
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
          const attachment = event.attachments?.[0]
          if (view.events.findLast(e => e.opId === opId) !== dispatch || !refsEqual(event.refs, dispatch.refs) || event.attachments?.length !== 1 ||
              attachment?.id !== event.event_id + '/text' || attachment.text !== event.text) throw error('产物记录或原文引用不一致。', 503)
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
          const attachment = event.attachments?.[0]
          if (previous !== dispatch || !refsEqual(event.refs,dispatch.refs) || event.attachments?.length !== 1 ||
              attachment?.id !== event.event_id+'/text' || attachment.text !== event.text) throw error('产物记录或原文引用不一致。',503)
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

async function inspected(provider, seat, selection, signal, allowCredits = false, resumeSessionId = null, access = { level: 'text' }) {
  const check = signal && typeof provider?.probe === 'function' ? provider.probe : provider?.inspect
  if (typeof check !== 'function') return blocked(seat, 'no_provider', '此席位没有已安装的连接器。')
  try {
    const report = await check.call(provider, { selection: structuredClone(selection), signal, allowCredits: allowCredits === true,
      access: structuredClone(access), ...(signal ? { resumeSessionId } : {}) })
    if (!report || (report.provider && report.provider !== seat) || !['ready', 'blocked'].includes(report.state)) {
      return blocked(seat, 'invalid_inspection', '无法确认此席位的检查结果。')
    }
    return { provider: seat, state: report.state, code: report.code ?? report.state,
      reason: report.reason ?? '', facts: structuredClone(report.facts ?? {}),
      ...(signal && typeof report.authorize === 'function' ? {authorize:report.authorize.bind(report)} : {}),
      ...(signal && typeof report.dispose === 'function' ? {dispose:report.dispose.bind(report)} : {}) }
  } catch {
    return blocked(seat, 'inspection_failed', '席位检查未完成，未发送。')
  }
}

function cancellable(work, signal) {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((ok, fail) => {
    const onAbort = () => fail(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve().then(() => {
      signal.throwIfAborted()
      return work()
    }).then(ok, fail).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export async function openRoom({ directory, providers, mode = 'local', onChange, profile }) {
  // Display names come from the shared profile (Yan may rename seats); the built-in names are the fallback.
  const shown = () => { try { return { ...names, ...(profile?.names?.() ?? {}) } } catch { return { ...names } } }
  const nameOf = seat => shown()[seat] ?? seat
  const aliases = () => Object.fromEntries(seats.map(seat => [seat, [shown()[seat]]]))
  if (!['local', 'protocol-fixture'].includes(mode)) throw error('不支持的房间模式。', 400)
  const db = openLedger(directory, mode)
  let view = { selections: bySeat(null), credits: bySeat(false), auto: bySeat(false), access: bySeat('text'),
    workspace: null, mentions: false, roles: structuredClone(defaultRoles), router: { ...defaultRouter }, memory: [], undone: [], fallback: false, chair: null, scene: structuredClone(defaultScene), queue: [], events: [], task: null }
  const defaultWorkspace = join(directory, 'workspace')
  const snapshots = createSnapshots(join(directory, 'snapshots.git'))
  // Requests waiting for Yan's approval while a seat replies. Not in the ledger until asked or answered.
  const approvals = new Map()
  let approvalSerial = 0
  let title = null
  let closing = false
  let fault = false
  let pending = null
  let controller = null
  const lastChecks = new Map()
  // Not part of the ledger: model catalogues read from the official clients, the text of the reply
  // that is being generated right now, and the latest quota reading each seat reported.
  const catalogs = new Map()
  const catalogLoads = new Map()
  // Replies being written right now, one per operation (a simultaneous chat has several at once).
  const lives = new Map()
  const quotas = new Map()
  try {
    for (const row of db.prepare('SELECT seq,body FROM events ORDER BY seq').iterate()) {
      const entry = JSON.parse(row.body)
      if (row.seq !== entry.seq) throw error('账本序号不一致。')
      apply(view, entry, mode)
      // A later real send supersedes an earlier "stopped before sending" note for that seat.
      if (mode === 'local' && entry.kind === 'dispatch') lastChecks.delete(entry.seat)
      if (entry.kind === 'receipt' && typeof entry.route?.quota === 'string') quotas.set(entry.seat, { quota: entry.route.quota, at: entry.at ?? null })
      if (mode === 'local' && ['blocked','skipped'].includes(entry.kind) && entry.code) {
        lastChecks.set(entry.seat,{selection:structuredClone(view.selections[entry.seat]),
          report:{...blocked(entry.seat,entry.code,'上次点名：'+entry.text),facts:{lastCheckEvent:entry.event_id}}})
      }
    }
  } catch (cause) { db.close(); throw cause }

  function revision() { return view.events.length }
  // Lets the host mirror the room's state elsewhere (the activity file). Calls are coalesced.
  let changeQueued = false
  function changed() {
    if (!onChange || changeQueued) return
    changeQueued = true
    setImmediate(() => { changeQueued = false; if (!closing) { try { onChange() } catch {} } })
  }
  function commit(...changes) {
    const { events: past, ...settled } = view
    const next = { ...structuredClone(settled), events: past.slice() }
    const batch = []
    for (const change of changes) {
      const seq = next.events.length + 1
      const event = { seq, event_id: 'evt-' + seq, taskId: next.task?.id ?? null,
        seat: next.task?.seat ?? null, opId: next.task?.opId ?? null, ...change }
      event.at ??= new Date().toISOString()
      event.actor = ['memory','approval','approval_result','steered'].includes(event.kind) ? event.by ?? 'yan'
        : ['queued','original'].includes(event.kind) && event.mentionedBy ? event.mentionedBy.seat
        : ['message','original','selection','credits','auto','access','workspace','mentions','roles','router','resume','abort','queued','exported','fallback','chair','scene'].includes(event.kind) ||
          (event.kind === 'session' && !event.auto) || (event.kind === 'unqueued' && event.byYan) ? 'yan'
        : ['artifact','handoff'].includes(event.kind) ? event.seat : 'system'
      event.task_id = event.taskId
      event.idempotency_key = event.opId && ['dispatch','artifact','receipt','handoff','complete'].includes(event.kind)
        ? event.opId + '/' + event.kind : event.event_id
      const previousForTask = event.taskId && next.events.findLast(e => e.taskId === event.taskId)
      event.native_session_map = { ...(previousForTask?.native_session_map ?? bySeat(null)) }
      if (event.nativeSessionId && event.seat) event.native_session_map[event.seat] = event.nativeSessionId
      event.refs ??= []
      event.attachments ??= []
      event.handoff_refs ??= []
      apply(next, event, mode)
      batch.push(event)
    }
    try {
      db.exec('BEGIN IMMEDIATE')
      const insert = db.prepare('INSERT INTO events(seq, body) VALUES(?, ?)')
      for (const event of batch) insert.run(event.seq, JSON.stringify(event))
      db.exec('COMMIT')
      view = next
      changed()
    } catch (cause) {
      try { db.exec('ROLLBACK') } catch {}
      fault = true
      controller?.abort()
      throw cause
    }
  }

  // Automatic routing in progress: the message it is about, and how to wait for or stop it.
  let routing = null, routingWork = null, routingController = null
  function interrupt(reason, extra) {
    const task = view.task
    if (!fault && task && ['ready','running'].includes(task.state)) {
      commit({ kind:'interrupted', ...(extra ?? {}), text: reason || (task.opId ? '已记录派发，缺少可靠终态。禁止再次执行该操作。' :
        '上阶段记录已保留。核对原文和交接后可继续尚未派发的席位。') })
    }
    controller?.abort()
    routingController?.abort()
  }
  // An old process may have died after intent or after committing a handoff.
  // Restoring never schedules a worker.
  try { interrupt() } catch (cause) { db.close(); throw cause }

  // A seat continues its last completed native session while the same model and effort stay selected,
  // no new session was requested since, and no later turn of that seat was left without a reply. It has already seen the room up to that turn's dispatch.
  function seatMemory(seat, selection = view.selections[seat]) {
    const receipt = view.events.findLast(e => e.kind === 'receipt' && e.seat === seat)
    if (!receipt || !equalChoice(receipt.selection, selection)) return null
    if (view.events.findLast(e => e.kind === 'session' && e.seat === seat)?.seq > receipt.seq) return null
    // A later turn that was sent but never completed leaves an unanswered message in that session. Start clean instead.
    if (view.events.some(e => e.kind === 'dispatch' && e.seat === seat && e.seq > receipt.seq)) return null
    const dispatch = view.events.findLast(e => e.kind === 'dispatch' && e.opId === receipt.opId)
    // A session opened with other file access (or another folder) is not continued.
    if (!dispatch || !sameAccess(dispatch.access, accessOf(seat))) return null
    // A persona that changed since that turn starts a new session, so the new one takes hold.
    if ((dispatch.persona ?? null) !== personaKey(seat)) return null
    return { sessionId: receipt.nativeSessionId, seenThrough: dispatch.seq }
  }
  const personaOf = seat => view.scene?.personas?.[seat] ?? ''
  const personaKey = seat => personaOf(seat) ? createHash('sha256').update(personaOf(seat)).digest('hex').slice(0, 16) : null
  function accessOf(seat) {
    const level = view.access[seat] ?? 'text'
    return level === 'text' ? { level } : { level, workspace: view.workspace ?? defaultWorkspace }
  }
  // What was said in the room outside the current task, as plain lines for a seat that was not addressed.
  function roomLines(taskId, afterSeq, skipOwnRepliesOf) {
    const all = []
    for (const e of view.events) {
      if (e.seq <= afterSeq || e.taskId === taskId) continue
      if (e.kind === 'message') all.push({ author:'yan', text:e.text })
      else if (e.kind === 'original' && e.fromMessage) continue
      else if (e.kind === 'original') all.push({ author:'yan', ...(e.scope === 'round' ? {} : { to:e.scope === 'single' ? e.seat : 'relay' }), text:e.text })
      else if (e.kind === 'artifact' && !e.passed && e.seat !== skipOwnRepliesOf) all.push({ author:e.seat, text:e.text })
    }
    const lines = []
    let size = 0
    for (const line of all.reverse()) {
      const text = line.text.length > 4000 ? line.text.slice(0,4000) + '…（已截断）' : line.text
      if (lines.length >= 40 || size + text.length > 24000) break
      size += text.length
      lines.unshift({ ...line, text })
    }
    return { lines, omitted: all.length - lines.length }
  }

  async function snapshot() {
    if (closing || fault) throw error('本次房间写入已关闭，请核对本地账本。',503)
    const state = structuredClone(view)
    const reports = await Promise.all(seats.map(seat => {
      const last = lastChecks.get(seat)
      const selection = state.selections[seat]
      if (last && ((!selection && !last.selection) || equalChoice(last.selection,selection))) {
        return structuredClone(last.report)
      }
      return inspected(providers[seat], seat, selection, undefined, state.credits[seat])
    }))
    return { ...state, revision: state.events.length, mode, providers: Object.fromEntries(seats.map((s,i) => [s,reports[i]])),
      sessions: Object.fromEntries(seats.map(seat => [seat,{ continues: mode === 'local' && Boolean(seatMemory(seat)) }])),
      catalogs: Object.fromEntries(seats.map(seat => [seat, structuredClone(catalogs.get(seat) ?? null)])),
      quotas: Object.fromEntries(seats.map(seat => [seat, structuredClone(quotas.get(seat) ?? null)])),
      ...(() => {
        const current = [...lives.values()].filter(entry => entry.taskId === view.task?.id)
          .map(entry => ({ opId: entry.opId, seat: entry.seat, text: entry.text, canSteer: typeof entry.steer === 'function' }))
        return { live: current[0] ?? null, lives: current }
      })(),
      approvals: [...approvals.values()].map(({ id, seat, kind, summary, at }) => ({ id, seat, kind, summary, at })),
      workspaceInUse: view.workspace ?? defaultWorkspace, workspaceIsDefault: !view.workspace,
      routing: routing ? { ...routing } : null, presets: rolePresets }
  }

  // Model lists come from the official clients themselves; reading one sends no model request.
  async function catalog(seat, refresh) {
    if (!seats.includes(seat)) throw error('请选择席位。',400)
    const cached = catalogs.get(seat)
    if (!cached || refresh) {
      if (!catalogLoads.has(seat)) {
        catalogLoads.set(seat, (async () => {
          const provider = providers[seat]
          let entry
          try {
            const items = typeof provider?.catalog === 'function' ? await provider.catalog({}) : null
            const clean = Array.isArray(items) ? items.slice(0,200).filter(item => textValue(item?.model) && item.model.length <= 128 &&
              Array.isArray(item.efforts) && item.efforts.length && item.efforts.every(e => textValue(e) && e.length <= 40)).map(item => ({
                model:item.model, label:textValue(item.label) ? item.label.slice(0,128) : item.model, efforts:item.efforts.slice(0,12),
                ...(textValue(item.defaultEffort) && item.efforts.includes(item.defaultEffort) ? {defaultEffort:item.defaultEffort} : {}) })) : null
            entry = clean?.length ? { items:clean, at:new Date().toISOString() }
              : { error: items === null ? '此席位当前不读取型号目录。' : '型号目录为空或格式无法识别。', at:new Date().toISOString() }
          } catch { entry = { error:'没有从官方客户端读到型号目录。', at:new Date().toISOString() } }
          if (!closing) catalogs.set(seat, entry)
        })().finally(() => catalogLoads.delete(seat)))
      }
      await catalogLoads.get(seat)
    }
    return snapshot()
  }

  async function step(signal) {
    if (view.task?.scope === 'chat') return runChat(signal)
    let dispose
    async function check(provider, seat, selection, resumeSessionId, access) {
      const report = await inspected(provider,seat,selection,mode === 'local' ? signal : undefined,view.credits[seat],resumeSessionId,access)
      if (report.dispose) {
        if (signal.aborted) await report.dispose()
        else dispose=report.dispose
      }
      return report
    }
    try { await runSeat(signal,check) }
    finally { if (dispose) await dispose() }
  }

  // A simultaneous chat: every member is checked and sent to at the same time; each answers on its own,
  // without seeing the others. One seat failing voids only its own answer.
  async function runChat(signal) {
    const task = view.task
    const waiting = task.members.filter(seat => !task.ops[seat])
    await Promise.allSettled(waiting.map(seat => runMember(signal, seat)))
    if (closing || fault || signal.aborted || view.task?.id !== task.id || !active(view.task) || view.task.state === 'interrupted_needs_review') return
    const answered = task.members.filter(seat => view.task.ops[seat]?.state === 'done').length
    commit({ kind:'complete', opId:null, text: answered ? '群聊回复已收齐。' : '这次群聊没有席位能回应。' })
  }
  async function runMember(signal, seat) {
    let dispose
    const check = async (provider, name, selection, resumeSessionId, access) => {
      const report = await inspected(provider, name, selection, mode === 'local' ? signal : undefined, view.credits[name], resumeSessionId, access)
      if (report.dispose) { if (signal.aborted) await report.dispose(); else dispose = report.dispose }
      return report
    }
    try { await runSeat(signal, check, seat) }
    catch {
      // Anything unexpected for this seat: record it for this seat only, unless the whole chat was stopped.
      if (!closing && !fault && !signal.aborted && view.task?.scope === 'chat' && active(view.task)) {
        const op = view.task.ops[seat]
        try {
          if (!op) commit({ kind:'skipped', seat, opId:null, text:'本轮未参与：连接器没有完成发送前检查。' })
          else if (op.state === 'running') commit({ kind:'interrupted', seat, opId:op.opId, text:'席位已发出消息，但这一席的回复没能完成，不会重发。' })
        } catch {}
      }
    } finally { if (dispose) await dispose() }
  }


  // What a review stage sees: nothing while answering; the answers under letters while judging; the answers
  // and the numbered reviews for the chair. Who wrote what is not shown.
  function reviewMaterial(task) {
    if (task.stage === 'answer') return []
    const bySeat = Object.fromEntries(Object.entries(task.labels).map(([letter, seat]) => [seat, letter]))
    const answers = view.events.filter(e => e.kind === 'artifact' && e.taskId === task.reviewOf && bySeat[e.seat])
      .sort((a, b) => bySeat[a.seat].localeCompare(bySeat[b.seat]))
      .map(e => ({ seat:e.seat, opId:e.opId, nativeSessionId:e.nativeSessionId, text:e.text, eventId:e.event_id, label:'方案 ' + bySeat[e.seat], part:'answer' }))
    if (task.stage === 'judge') return answers
    const reviews = view.events.filter(e => e.kind === 'artifact' && e.taskId === task.judgedIn)
      .map((e, i) => ({ seat:e.seat, opId:e.opId, nativeSessionId:e.nativeSessionId, text:e.text, eventId:e.event_id, label:'评审 ' + (i + 1), part:'review' }))
    return [...answers, ...reviews]
  }
  // A finished review stage queues the next one at the front: answers, then anonymous reviews, then the chair.
  function followReview() {
    const task = view.task
    if (task.scope !== 'review' || task.followed || task.stage === 'chair') return
    task.followed = true
    const original = view.events.find(e => e.kind === 'original' && e.taskId === task.id)
    const replies = view.events.filter(e => e.kind === 'artifact' && e.taskId === task.id)
    if (replies.length < (task.stage === 'answer' ? 2 : 1)) {
      commit({ kind:'notice', taskId:null, seat:null, opId:null, text:'评审轮只收到 ' + replies.length + ' 份' + (task.stage === 'answer' ? '回答' : '评审') + '，没有继续。' })
      return
    }
    const next = task.stage === 'answer'
      ? { stage:'judge', members:task.members.filter(seat => replies.some(e => e.seat === seat)), reviewOf:task.id,
          labels:Object.fromEntries(replies.map((e, i) => ['ABCDEF'[i], e.seat])) }
      : { stage:'chair', members:task.members, reviewOf:task.reviewOf, judgedIn:task.id, labels:task.labels }
    const req = { type:'review', text:original.text, chair:task.chair, ...next }
    commit({ kind:'queued', taskId:null, seat:null, opId:null, front:true, hop:0, request:req, text:'评审：' + reviewStages[next.stage] })
  }

  // With hand-over on, a seat that stopped before sending because its quota is used up passes the request on:
  // a single request goes to the next seat in the hand-off order; a relay step to a seat not yet in the relay,
  // which takes over that step's part. Seats already tried, without a model choice, or known to be out of
  // quota are skipped. Nothing had been sent, so nothing is resent.
  function handOver(seat, code) {
    const task = view.task
    if (!view.fallback || !quotaCodes.includes(code) || task?.state !== 'blocked' || task.opId) return
    const original = view.events.find(e => e.kind === 'original' && e.taskId === task.id)
    const preference = [...view.roles.order, ...seats.filter(name => !view.roles.order.includes(name))]
    const outOfQuota = name => { const last = lastChecks.get(name); return Boolean(last && quotaCodes.includes(last.report.code) && equalChoice(last.selection, view.selections[name])) }
    const usable = name => name !== seat && view.selections[name] && !outOfQuota(name)
    if (task.scope === 'single') {
      const tried = [...(original?.tried ?? []), seat]
      const to = preference.find(name => usable(name) && !tried.includes(name))
      if (!to) { commit({ kind:'notice', taskId:null, seat:null, opId:null, text:nameOf(seat) + ' 的额度用完了，没有别的席位可以接手。' }); return }
      commit({ kind:'handover', taskId:null, seat:null, opId:null, from:seat, to, text:nameOf(seat) + ' 的额度用完了，这条转交给 ' + nameOf(to) + '。' })
      request({ type:'ask', seat:to, text:original.text, tried })
    } else if (!task.scope) {
      const order = task.order ?? seats
      const to = preference.find(name => usable(name) && !order.includes(name))
      if (!to) { commit({ kind:'notice', taskId:null, seat:null, opId:null, text:nameOf(seat) + ' 的额度用完了，接力里没有空着的席位能接替这一棒。' }); return }
      const part = { ...view.roles.parts, ...(task.parts ?? {}) }[seat]
      commit({ kind:'substituted', to, part, text:nameOf(seat) + ' 的额度用完了，这一棒由 ' + nameOf(to) + ' 接替（' + part.split('：')[0] + '）。' })
    }
  }

  // A seat at the ask level wants to change a file or run a command: the room records the request and waits
  // for Yan. No answer within ten minutes, a stopped turn or a closed room all mean no.
  function askYan(seat, opId, request, signal) {
    return new Promise(resolve => {
      if (closing || fault || signal?.aborted) return resolve(false)
      const id = 'apr-' + (++approvalSerial) + '-' + randomUUID().slice(0, 8)
      const summary = String(request?.summary ?? '').slice(0, 300) || '一项操作'
      const kind = request?.kind === 'command' ? 'command' : 'edit'
      const settle = (allow, note, by) => {
        const entry = approvals.get(id)
        if (!entry) return
        approvals.delete(id)
        clearTimeout(entry.timer)
        signal?.removeEventListener('abort', onAbort)
        if (note && !closing && !fault) { try { commit({ kind:'approval_result', taskId:null, seat:null, opId:null, ref:id, allow, by, text:note }) } catch {} }
        resolve(allow)
      }
      const onAbort = () => settle(false, null)
      const timer = setTimeout(() => settle(false, nameOf(seat) + ' 的请求十分钟没有答复，已拒绝：' + summary, 'system'), approvalTimeoutMs)
      approvals.set(id, { id, seat, opId, kind, summary, at: new Date().toISOString(), timer, settle })
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        commit({ kind:'approval', taskId:null, seat:null, opId:null, ref:id, by:seat, aboutOp:opId, request:{ kind, summary },
          text:nameOf(seat) + ' 请求' + (kind === 'command' ? '运行命令' : '改动文件') + '：' + summary })
      } catch { settle(false, null) }
    })
  }

  async function runSeat(signal, check, member) {
    // member: one seat of a simultaneous chat, answering alongside the others in the same task.
    const taskId = view.task.id
    const seat = member ?? view.task.seat
    const opId = taskId + '/' + seat
    const provider = providers[seat]
    const selection = structuredClone(view.selections[seat])
    const allowCredits = view.credits[seat] === true
    const memory = mode === 'local' && selection ? seatMemory(seat, selection) : null
    // Chatting is conversation: the seats answer in text whatever file access they have for tasks.
    const textOnly = Boolean(member) || (view.task.scope === 'round' && view.task.chat === true)
    const accessFor = () => textOnly ? { level: 'text' } : accessOf(seat)
    const access = accessFor()
    if (access.workspace === defaultWorkspace) mkdirSync(defaultWorkspace, { recursive: true, mode: 0o700 })
    const resumeSessionId = memory?.sessionId ?? null
    const round = view.task.scope === 'round'
    const reviewing = view.task.scope === 'review'
    const skips = round || Boolean(member) || (reviewing && view.task.stage !== 'chair')
    const relay = !view.task.scope
    const stop = (text,code) => commit({ kind: skips ? 'skipped' : 'blocked', text: skips ? '本轮未参与：' + text : text, ...(code ? {code} : {}),
      ...(member ? { seat, opId: null } : {}) })
    if (!selection && !(mode === 'local' && view.task.scope === 'single' && provider?.probeWithoutSelection)) {
      stop('请为本席位手动选择型号和推理档位。','selection_required'); return
    }
    // A user-directed task can open the selected native client. UI polling calls only inspect().
    const report = await cancellable(() => check(provider,seat,selection,resumeSessionId,access),signal)
    signal.throwIfAborted()
    if (mode === 'local' && provider?.probe) {
      const {provider:seatName,state,code,reason,facts} = report
      if (state === 'blocked') lastChecks.set(seat,{selection,report:{provider:seatName,state,code,reason,facts}})
      else lastChecks.delete(seat)
      if (typeof facts?.quota === 'string') quotas.set(seat, { quota:facts.quota, at:new Date().toISOString() })
    }
    if (report.state !== 'ready') { stop(report.reason || '该席位未满足发送条件。', report.code); handOver(seat, report.code); return }
    if (!selection) { stop('请为本席位手动选择型号和推理档位。','selection_required'); return }
    const events = view.events.filter(event => event.taskId === taskId)
    const original = events.find(event => event.kind === 'original')
    let execute
    let boundSession = null
    let preflightEvidence = null
    let resumed = false
    if (mode === 'protocol-fixture') {
      if (typeof provider.execute === 'function') execute = provider.execute.bind(provider)
    } else if (report.authorize || typeof provider.authorize === 'function') {
      // Only a trusted, server-side connector can return this per-operation capability.
      // It owns its checked native process: inspect() and browser input cannot grant it.
      const authorize = report.authorize ?? provider.authorize.bind(provider)
      const permit = await cancellable(() => authorize({ taskId, opId, selection: structuredClone(selection),
        text:original.text,scope:view.task.scope ?? 'relay',allowCredits,resumeSessionId,access,signal }),signal)
      signal.throwIfAborted()
      if (permit?.state === 'blocked') { stop(permit.reason || '当前原生会话无法派发。',permit.code); return }
      if (permit?.provider === seat && permit.taskId === taskId && permit.opId === opId &&
          equalChoice(permit, selection) && textValue(permit.nativeSessionId) && typeof permit.execute === 'function' &&
          bothStated(permit.selectionEvidence)) {
        boundSession = permit.nativeSessionId
        resumed = permit.resumed === true && boundSession === resumeSessionId
        preflightEvidence = sourcesOf(permit.selectionEvidence)
        execute = permit.execute.bind(permit)
      }
    }
    if (!execute) { stop('缺少绑定本次操作、有效选择和同一原生会话的发送许可。'); return }
    // A seat that may write gets a snapshot of the folder first, so this turn can be undone.
    const writes = ['write','ask'].includes(access.level) && access.workspace
    let before = null
    if (writes) { try { before = await snapshots.take(access.workspace, 'before ' + opId) } catch { before = null } }
    signal.throwIfAborted()
    if (!equalChoice(selection,view.selections[seat]) || allowCredits !== (view.credits[seat] === true) || !sameAccess(access, accessFor())) {
      stop('预检期间选择或额度设置已变更，请核对后继续。'); return
    }
    // In a round, the earlier seats' replies are what this seat should see; seats that passed said nothing.
    const handoffs = member ? [] : reviewing ? reviewMaterial(view.task) : events.filter(event => event.kind === 'artifact' && !event.passed).map(event => ({
      seat:event.seat, opId:event.opId, nativeSessionId:event.nativeSessionId, text:event.text, eventId:event.event_id,
    }))
    const inputs = [original.event_id, ...handoffs.map(h => h.eventId)]
    // A continued session only needs what happened since its last turn; a new one gets the recent room record.
    const context = mode !== 'local' ? undefined : resumed ? roomLines(taskId, memory.seenThrough, seat) : roomLines(taskId, 0, null)
    commit({ kind:'dispatch', opId, selection, text:'已登记本次派发意图。', refs:inputs, ...(allowCredits ? {allowCredits} : {}),
      ...(member ? {seat} : {}), ...(personaKey(seat) ? {persona:personaKey(seat)} : {}),
      ...(resumed ? {resumed} : {}), ...(context?.lines.length ? {contextLines:context.lines.length} : {}),
      ...(access.level !== 'text' ? {access} : {}),
      ...(boundSession ? {nativeSessionId:boundSession,selectionEvidence:preflightEvidence} : {}) })
    const dispatchId = view.events.at(-1).event_id
    lives.set(opId, { opId, seat, taskId, text:'', steer:null })
    const onText = text => { const entry = lives.get(opId); if (entry && typeof text === 'string') entry.text = text.slice(-200000) }
    let result
    try {
      result = await cancellable(() => execute({ taskId, opId, text:original.text, handoffs, selection: structuredClone(selection),
        scope:view.task.scope ?? 'relay', ...(context ? {context} : {}), access,
        roles: view.task.scope ? undefined : { order: view.task.order ?? seats, parts: { ...view.roles.parts, ...(view.task.parts ?? {}) } },
        review: reviewing ? { stage: view.task.stage, chair: view.task.chair, count: view.task.members.length } : undefined,
        mentions: view.mentions && ['single','round'].includes(view.task.scope) && (view.task.hop ?? 0) < mentionLimit,
        ...(view.task.mentionedBy ? {askedBy:view.task.mentionedBy.seat} : {}), onText, signal,
        approve: request => askYan(seat, opId, request, signal),
        persona: personaOf(seat), names: shown(),
        onSteerReady: fn => { const entry = lives.get(opId); if (entry && typeof fn === 'function') entry.steer = fn },
        memory: { notes: view.memory.filter(item => !resumed || item.seq > memory.seenThrough).map(({ note, by }) => ({ note, by })), fresh: !resumed },
        // After a pause or abort, the seat reports whether its CLI confirmed that the turn stopped.
        onStopped: (confirmed, note) => {
          if (closing || fault) return
          try { commit({ kind:'notice', taskId:null, seat:null, opId:null, aboutOp:opId,
            text:nameOf(seat) + (typeof note === 'string' && note ? note : confirmed ? ' 的官方客户端确认已停止被取消的这一轮。' : ' 的官方客户端没有确认是否停止被取消的这一轮。') }) } catch {}
        } }), signal)
    } finally { lives.delete(opId) }
    // What changed in the folder during the turn, whether or not the reply is adopted.
    let files = null
    if (before) {
      try {
        const after = await snapshots.take(access.workspace, 'after ' + opId)
        const changed = await snapshots.changes(access.workspace, before, after)
        if (changed.length) files = { workspace: access.workspace, before, after, changed: changed.slice(0, 200) }
      } catch { files = null }
    }
    // A chat member's failure voids only its own answer; anywhere else the task stops.
    const fail = text => member ? commit({ kind:'interrupted', seat, opId, text, ...(files ? { files } : {}) }) : interrupt(text, files ? { files } : undefined)
    // Words Yan added that the seat could not take mid-reply go to it as its next message.
    const missed = Array.isArray(result?.steerMissed) ? result.steerMissed.filter(textValue).slice(0, 5) : []
    if (missed.length && !closing && !fault) {
      for (const text of missed.reverse()) commit({ kind:'queued', taskId:null, seat:null, opId:null, front:true, hop:0,
        request:{ type:'ask', seat, text:'（补充上一条）' + text }, text:'补充给 ' + nameOf(seat) + '：这一轮没来得及接收，排在下一条' })
    }
    signal.throwIfAborted()
    if (result?.taskId !== taskId || result.opId !== opId) {
      fail('回执无法关联本任务及原操作。停止交接，禁止补发。'); return
    }
    if (!textValue(result.nativeSessionId) || (boundSession && result.nativeSessionId !== boundSession)) {
      fail('原生会话未知或与发送时不符。停止交接，禁止补发。'); return
    }
    if (result.sessionLost === true && textValue(result.stopped)) {
      fail('没有发出：' + result.stopped.slice(0,200) + '。中止本任务后可重新点名。')
      commit({ kind:'session', seat, taskId:null, opId:null, auto:true, text:'上一轮会话无法接续，下次点名这一席将开新会话。' })
      return
    }
    if (textValue(result.stopped)) {
      fail('席位已发出消息，但回复不能采用：' + result.stopped.slice(0,200) + '。停止交接，禁止补发。'); return
    }
    const resultSelectionEvidence = sourcesOf(result.selectionEvidence)
    // A native response may omit effort. Preserve a same-process pre-send reading for that field,
    // but never use it to erase a reported deviation or a claimed observation with no value.
    const inconsistent = choiceFields.some(key => result[key] != null
      ? result[key] !== selection[key]
      : verifiedSource(resultSelectionEvidence[key]) || !preflightEvidence)
    if (inconsistent) {
      fail('回执中的型号或档位未确认或偏离手选组合。停止交接，保留原选择，禁止补发。'); return
    }
    if (!textValue(result.text)) {
      fail('未收到可核对的正文。停止交接，禁止补发。'); return
    }
    const selectionEvidence = Object.fromEntries(choiceFields.map(key => [key,
      verifiedSource(resultSelectionEvidence[key]) ? resultSelectionEvidence[key] : preflightEvidence?.[key] ?? resultSelectionEvidence[key],
    ]))
    if (mode === 'local' && !modelConfirmed(selectionEvidence)) {
      fail('回执没有报告实际应答的型号。停止交接，保留原选择，禁止补发。'); return
    }
    const output = { opId, selection, selectionEvidence, resultSelectionEvidence, nativeSessionId: result.nativeSessionId }
    const route = routeFacts(result.route)
    if (typeof route?.quota === 'string') quotas.set(seat, { quota:route.quota, at:new Date().toISOString() })
    // Nothing to add: a discussion seat, a chat member, or a later relay seat may answer PASS.
    const passed = (round || Boolean(member) || (relay && seat !== (view.task.order ?? seats)[0])) && isPass(result.text)
    // A relay that turns out not to be a task ends after the first seat answers it plainly.
    const notTask = relay && !passed && /^\s*[（(]?\s*无需接力\s*[）)]?\s*$/m.test(result.text)
    const replyText = notTask ? result.text.replace(/^\s*[（(]?\s*无需接力\s*[）)]?\s*$/gm, '').trim() || result.text : result.text
    // What the seat did in its folder: files read or changed, commands run. Plain lines only.
    const activity = Array.isArray(result.activity) ? result.activity.filter(line => typeof line === 'string' && line.trim())
      .slice(0, 60).map(line => line.slice(0, 300)) : []
    const artifactId = 'evt-' + (revision()+1)
    const receiptId = 'evt-' + (revision()+2)
    const nextSeat = notTask ? undefined : followingSeat(view.task)
    const artifact = { ...output, ...(passed ? {passed} : {}), ...(activity.length ? {activity} : {}), ...(files ? {files} : {}), kind:'artifact', text:replyText, refs:inputs,
      attachments:[{id:artifactId + '/text',name:seat+'.txt',text:replyText}], ...(member ? {seat} : {}) }
    const receipt = { ...output, ...(route ? {route} : {}), kind:'receipt', text:'已按操作编号与原生会话登记回执；型号与档位的读数来源分别保存。', refs:[dispatchId,artifactId], ...(member ? {seat} : {}) }
    if (member) {
      commit(artifact, receipt)
      if (!passed) remember(notesIn(replyText), seat, artifactId)
      return
    }
    commit(artifact, receipt,
      nextSeat ? { kind:'handoff', opId, toSeat:nextSeat, text:'已把结果交给下一席。', refs:[receiptId], handoff_refs:[artifactId] } :
        { kind:'complete', opId, text:view.task.scope === 'single' ? '已收到指定席位的回执。' : round ? '本轮讨论结束。'
          : reviewing ? '评审：' + reviewStages[view.task.stage] + '完成。' : notTask ? '这不是需要分工的任务，接力到此结束。' : '接力回执已收齐。',
          refs:[receiptId], handoff_refs:[artifactId], ...(notTask ? {early:true} : {}) })
    if (!passed) remember(notesIn(replyText), seat, artifactId)
  }

  // Room memory: kept in the ledger, mirrored to MEMORY.md beside it for people and other tools.
  function remember(notes, by, fromEvent) {
    const known = new Set(view.memory.map(item => item.note))
    const fresh = notes.filter(note => !known.has(note))
    if (!fresh.length) return
    commit(...fresh.map(note => ({ kind:'memory', taskId:null, seat:null, opId:null, action:'add', note, by,
      ...(fromEvent ? {fromEvent} : {}), text:'记住：' + note })))
    writeMemory()
  }
  function writeMemory() {
    try {
      const lines = ['# 房间记忆', '', '由 AI Room 维护；在房间里增删，这里只是副本。', '',
        ...view.memory.map(item => '- ' + item.note + '（' + (item.by === 'yan' ? 'Yan' : nameOf(item.by)) + '，#' + item.seq + '）')]
      writeFileSync(join(directory, 'MEMORY.md'), lines.join('\n') + '\n', { mode: 0o600 })
    } catch { /* The ledger stays the record. */ }
  }

  // A plain Markdown record of the conversation: what Yan said, each seat's reply with its model, and the
  // room's own decisions. Bookkeeping (dispatches, receipts) is left out.
  function exportMarkdown(since) {
    const when = at => at ? new Date(at).toLocaleString('zh-CN', { hour12:false }) : ''
    const who = seat => seat === 'yan' ? 'Yan' : nameOf(seat) ?? seat
    const quote = text => text.split('\n').map(line => '> ' + line).join('\n')
    const out = ['# ' + (title ?? 'AI Room') + ' 纪要', '', '导出时间：' + when(new Date().toISOString()) +
      (since ? '（第 ' + (since + 1) + ' 条之后）' : ''), '', '## 成员', '', '- Yan',
      ...seats.map(seat => '- ' + nameOf(seat) + '：' + (view.selections[seat] ? view.selections[seat].model + ' · ' + view.selections[seat].effort : '未选择')),
      '', '## 记录', '']
    let count = 0
    for (const e of view.events) {
      if (e.seq <= since) continue
      let head = null, body = null
      if (e.kind === 'message') { head = 'Yan'; body = e.text }
      else if (e.kind === 'original' && !e.fromMessage) {
        const to = e.mentionedBy ? who(e.mentionedBy.seat) + ' → @' + who(e.seat)
          : 'Yan → ' + (e.scope === 'single' ? '@' + who(e.seat) : e.scope === 'round' ? '群聊' : e.scope === 'review' ? '评审（' + reviewStages[e.stage] + '）'
            : '接力（' + (e.order ?? seats).map(who).join(' → ') + '）')
        if (e.fromQueue || (e.scope === 'review' && e.stage !== 'answer')) { out.push('*' + to + '*（' + when(e.at) + '）', ''); count++; continue }
        head = to; body = e.text
      } else if (e.kind === 'artifact' && !e.passed) {
        head = who(e.seat) + '（' + e.selection.model + ' · ' + e.selection.effort + '）'
        body = e.text + (e.activity?.length ? '\n\n动手记录：\n' + e.activity.map(line => '- ' + line).join('\n') : '')
      } else if (['routed', 'memory', 'blocked', 'interrupted', 'notice', 'undone', 'approval_result', 'steered', 'handover'].includes(e.kind)) {
        out.push(quote(e.text), ''); count++; continue
      } else continue
      out.push('**' + head + '**（' + when(e.at) + '）', '', body, '')
      count++
    }
    out.push('## 房间记忆', '', ...(view.memory.length ? view.memory.map(item => '- ' + item.note + '（' + who(item.by) + '）') : ['（没有）']), '')
    return { text: out.join('\n'), count }
  }

  function schedule() {
    if (pending) return
    controller = new AbortController()
    const {signal} = controller
    pending = (async () => {
      await new Promise(resolve => setImmediate(resolve))
      for (;;) {
        while (!closing && !fault && !signal.aborted && view.task?.state === 'ready') await step(signal)
        if (closing || fault || signal.aborted) break
        // A finished task may hand work on: seat-to-seat mentions first, then whatever was queued.
        if (view.task?.state === 'completed') { followMentions(); followReview() }
        if (!startNext()) break
      }
    })().catch(() => {
      if (closing || fault || signal.aborted) return
      if (view.task?.state === 'running') interrupt()
      else if (view.task?.state === 'ready') commit({kind:'blocked',text:'连接器未完成发送前检查。'})
    }).finally(() => {
      pending = null
      controller = null
      if (!closing && !fault && view.task?.state === 'ready') schedule()
      // A running task that was aborted leaves the queue to go on.
      else if (!closing && !fault && !active(view.task) && view.queue.length) startNext()
    })
  }
  async function whenIdle() { while (pending || routingWork) await (pending ?? routingWork) }

  // Requests that arrive while a task runs wait in line. A task that stopped (blocked, or waiting for a
  // review of an unknown result) is closed by a new request; nothing it already sent is ever resent.
  function request(req, { hop = 0, mentionedBy } = {}) {
    if (view.task && ['ready','running'].includes(view.task.state)) {
      commit({ kind:'queued', taskId:null, seat:null, opId:null, request:req, hop, ...(mentionedBy ? {mentionedBy, front:true} : {}), text:req.text })
      return
    }
    if (active(view.task)) {
      commit({ kind:'abort', text:'已由新的请求取代。' + (view.task.opId ? '原提交远端结果未确认，不会重发。' : '') })
    }
    if (view.queue.length) {
      commit({ kind:'queued', taskId:null, seat:null, opId:null, request:req, hop, ...(mentionedBy ? {mentionedBy, front:true} : {}), text:req.text })
      startNext()
      return
    }
    begin(req, { hop, mentionedBy })
  }
  function begin(req, { hop = 0, mentionedBy, fromQueue, fromMessage } = {}) {
    const order = req.type === 'start' ? view.roles.order : null
    const review = req.type === 'review'
    commit({ kind:'original', opId:null, taskId:randomUUID(), text:req.text,
      seat: req.type === 'ask' ? req.seat : req.type === 'round' || req.type === 'chat' ? req.members[0] : review ? (req.stage === 'chair' ? req.chair : req.members[0]) : order[0],
      ...(review ? { scope:'review', stage:req.stage, members:req.members, chair:req.chair,
        ...(req.reviewOf ? { reviewOf:req.reviewOf, labels:req.labels } : {}), ...(req.judgedIn ? { judgedIn:req.judgedIn } : {}) } : {}),
      ...(order ? {order} : {}), ...(fromMessage ? {fromMessage} : {}),
      ...(req.type === 'ask' ? {scope:'single'} : req.type === 'round' ? {scope:'round', members:req.members, ...(req.scene ? {chat:true} : {})}
        : req.type === 'chat' ? {scope:'chat', members:req.members} : {}),
      ...(hop ? {hop} : {}), ...(mentionedBy ? {mentionedBy} : {}), ...(fromQueue ? {fromQueue} : {}),
      ...(Array.isArray(req.tried) ? {tried:req.tried} : {}) })
    schedule()
  }
  function startNext() {
    if (closing || fault || active(view.task) || !view.queue.length) return false
    const next = view.queue[0]
    let req = next.request
    // A queued discussion goes to the seats that take part when it starts.
    if (req.type === 'round' && !req.scene) {
      const members = seats.filter(seat => view.auto[seat])
      if (!members.length) {
        commit({ kind:'unqueued', taskId:null, seat:null, opId:null, queueRef:next.id, text:'没有主动参与的席位，排队的讨论已取消。' })
        return startNext()
      }
      req = { ...req, members }
    }
    begin(req, { hop:next.hop, mentionedBy:next.mentionedBy, fromQueue:next.id })
    return true
  }
  function followMentions() {
    const task = view.task
    if (!view.mentions || task.followed || !['single','round','chat'].includes(task.scope)) return
    task.followed = true
    const replies = view.events.filter(e => e.taskId === task.id && e.kind === 'artifact' && !e.passed)
    const asks = []
    for (const reply of replies) {
      for (const { seat, line } of mentionsIn(reply.text, reply.seat, aliases())) {
        if (!asks.some(item => item.seat === seat)) asks.push({ seat, line, by: reply })
      }
    }
    if (!asks.length) return
    const hop = (task.hop ?? 0) + 1
    if (hop > mentionLimit) {
      commit({ kind:'notice', taskId:null, seat:null, opId:null, text:'席位之间的互相点名已到 ' + mentionLimit + ' 跳上限，没有继续转交。等 Yan 决定。' })
      return
    }
    // Queued at the front, in the order the replies named them.
    for (const { seat, line, by } of asks.reverse()) {
      commit({ kind:'queued', taskId:null, seat:null, opId:null, front:true, hop, mentionedBy:{ seat:by.seat, eventId:by.event_id },
        request:{ type:'ask', seat, text:nameOf(by.seat) + ' 在房间里点名你：' + line }, text:nameOf(by.seat) + ' 点名 ' + nameOf(seat) })
    }
  }

  // Asks the chosen small model, through the normal seat path, who should take a message.
  // Nothing is sent to the seats until the answer is read; any failure leaves the message as a plain remark.
  function routeMessage(message) {
    routingController = new AbortController()
    routingWork = decide(message, routingController).finally(() => { routing = null; routingWork = null; routingController = null })
  }
  async function decide(message, controller) {
    const router = { ...view.router }
    const provider = providers[router.seat]
    const options = seats.filter(seat => view.selections[seat]).map(seat => '- ' + seat + '（' + nameOf(seat) + '）：' + view.roles.parts[seat]).join('\n') || '- （还没有选好型号的席位）'
    // The last few things said in the room, shortened, so a follow-up like "继续" can be placed.
    const recent = []
    for (const e of view.events) {
      if (e.seq >= message.seq) break
      if (e.kind === 'message') recent.push('[Yan]: ' + e.text)
      else if (e.kind === 'original' && !e.fromMessage && !e.fromQueue) recent.push('[Yan → ' + (e.scope === 'single' ? nameOf(e.seat) : e.scope === 'review' ? '评审' : e.scope === 'round' ? '群聊' : '接力') + ']: ' + e.text)
      else if (e.kind === 'artifact' && !e.passed) recent.push('[' + nameOf(e.seat) + ']: ' + e.text)
    }
    const context = recent.slice(-6).map(line => line.replace(/\s+/g, ' ').slice(0, 300))
    const prompt = ['你是 AI Room 的分派员，只负责判断 Yan 的这条消息该由谁回应，不回答消息本身。', '席位：\n' + options,
      ...(context.length ? ['最近的房间记录（只供判断，不需要回应）：\n' + context.join('\n')] : []), 'Yan 的消息：\n' + message.text,
      '只输出一行 JSON，不要任何别的文字。格式之一：{"action":"single","seat":"neon|claude|codex","reason":"一句话"}、{"action":"chat","reason":"一句话"}、{"action":"none","reason":"一句话"}。',
      '规则：打招呼、问大家（比如“你们看得到吗”）、征求意见时用 chat，让大家各回一句；问了一个具体问题或点了某一席时，选最合适的一席（single）；' +
      '只有 Yan 明确说不用回复、或只是留一条记录时才用 none。Yan 在提问、点名或要求回复时绝不能用 none；拿不准时选一席简短回答。'].join('\n\n')
    routing = { eventId: message.event_id, seat: router.seat }
    let decision = null, failure = null
    try {
      const report = await inspected(provider, router.seat, { model: router.model, effort: router.effort }, mode === 'local' ? controller.signal : undefined, false, null, { level: 'text' })
      if (report.state !== 'ready') failure = report.reason || '分派席位未就绪'
      else {
        const authorize = report.authorize ?? provider.authorize?.bind(provider)
        const permit = mode === 'protocol-fixture' ? { execute: provider.route?.bind(provider) ?? provider.execute.bind(provider) }
          : await authorize?.({ taskId:'route', opId:'route/' + message.event_id, selection:{ model:router.model, effort:router.effort }, scope:'single' })
        if (!permit?.execute) failure = '分派席位没有给出发送许可'
        else {
          const result = await permit.execute({ taskId:'route', opId:'route/' + message.event_id, text:prompt, handoffs:[], scope:'single',
            selection:{ model:router.model, effort:router.effort }, signal:controller.signal, onText:() => {}, onStopped:() => {} })
          const json = typeof result?.text === 'string' ? /\{[\s\S]*\}/.exec(result.text)?.[0] : null
          try { decision = json ? JSON.parse(json) : null } catch { decision = null }
          if (!decision) failure = result?.stopped ?? '分派结果无法识别'
          // The answer must come from the model that was chosen; another model's answer is not used.
          else if (mode === 'local' && result.model !== router.model) { decision = null; failure = '应答型号 ' + (result.model ?? '未知') + ' 与所选 ' + router.model + ' 不符' }
        }
        await report.dispose?.()
      }
    } catch { failure = '分派过程中断' }
    routing = null
    if (closing || fault) return
    if (controller.signal.aborted) failure = '分派被中止'
    // The router no longer starts relays (switch scenes for that); an old "relay" answer counts as everyone replying.
    if (decision?.action === 'relay') decision.action = 'chat'
    const valid = decision && !controller.signal.aborted && (decision.action === 'chat' || decision.action === 'none' || (decision.action === 'single' && seats.includes(decision.seat) && view.selections[decision.seat]))
    const reason = typeof decision?.reason === 'string' ? decision.reason.slice(0, 200) : ''
    const by = nameOf(router.seat) + ' ' + router.model
    if (!valid) {
      commit({ kind:'routed', taskId:null, seat:null, opId:null, about:message.event_id, by:router, decision:null,
        text:'自动分派没有完成（' + (failure ?? '结果无效') + '），这条消息按普通发言保留。' })
      return
    }
    const chatMembers = seats.filter(seat => view.selections[seat])
    const target = decision.action === 'single' ? '交给 ' + nameOf(decision.seat) : decision.action === 'chat' ? '大家各回一句' : '不需要席位回应'
    commit({ kind:'routed', taskId:null, seat:null, opId:null, about:message.event_id, by:router, decision:{ action:decision.action, ...(decision.seat ? {seat:decision.seat} : {}), reason },
      text:'自动分派（' + by + '）：' + target + (reason ? '。' + reason : '') })
    if (decision.action === 'none') return
    if (decision.action === 'chat' && !chatMembers.length) return
    const req = decision.action === 'single' ? { type:'ask', seat:decision.seat, text:message.text } : { type:'chat', text:message.text, members:chatMembers }
    if (view.task && ['ready','running'].includes(view.task.state)) {
      commit({ kind:'queued', taskId:null, seat:null, opId:null, request:req, hop:0, text:req.text })
      return
    }
    if (active(view.task)) commit({ kind:'abort', text:'已由新的请求取代。' + (view.task.opId ? '原提交远端结果未确认，不会重发。' : '') })
    begin(req, { fromMessage:message.event_id })
  }

  function checkWorkspace(path) {
    if (typeof path !== 'string' || !path.trim()) throw error('请提供工作文件夹路径。', 400)
    let real
    try { real = realpathSync(resolve(path.trim().replace(/^~(?=$|\/)/, homedir()))) } catch { throw error('找不到这个文件夹。', 400) }
    if (!statSync(real).isDirectory()) throw error('这不是一个文件夹。', 400)
    const home = realpathSync(homedir())
    if (!real.startsWith(home + sep) || real.startsWith(join(home, 'Library') + sep) || real === join(home, 'Library')) {
      throw error('工作文件夹必须在你的用户目录里（不能是用户目录本身或“资源库”）。', 400)
    }
    return real
  }

  async function dispatch(cmd) {
    if (closing || fault) throw error('房间已停止写入。',503)
    // Reading a model list changes nothing in the ledger, so it does not depend on the revision.
    if (cmd?.type === 'catalog') return catalog(cmd.seat, cmd.refresh === true)
    if (!cmd || !Number.isSafeInteger(cmd.revision) || cmd.revision !== revision()) throw error('房间已更新，请刷新读取最新记录。')
    switch (cmd.type) {
      case 'note':
      {
        if (!textValue(cmd.text)) throw error('请输入群聊原文。',400)
        // With seats set to take part on their own, a message opens a discussion round among them.
        // While a task runs, the round waits in line; a stopped task is never closed by a plain message.
        const members = seats.filter(seat => view.auto[seat])
        if (members.length && (!active(view.task) || ['ready','running'].includes(view.task.state))) request({ type:'round', members, text:cmd.text })
        else commit({kind:'message',taskId:null,seat:null,opId:null,text:cmd.text})
        break
      }
      case 'pause':
        if (!['ready','running'].includes(view.task?.state)) throw error('当前没有可暂停的派发。')
        interrupt(view.task.opId ? '本机已暂停派发，远端取消与原提交结果未确认。禁止补发。' :
          '本机已暂停。核对原文及已交接产物后，可继续尚未派发的席位。')
        break
      case 'select':
        if (!seats.includes(cmd.seat) || !textValue(cmd.model) || !textValue(cmd.effort)) throw error('请提供有效席位、型号和档位。',400)
        if (!equalChoice(view.selections[cmd.seat],cmd)) {
          commit({ kind:'selection', seat:cmd.seat, taskId:null, opId:null, selection:choiceOf(cmd), text:'已保存手动选择。' })
        }
        break
      case 'reset':
        if (!seats.includes(cmd.seat)) throw error('请选择要开新会话的席位。',400)
        if (seatMemory(cmd.seat)) commit({ kind:'session', seat:cmd.seat, taskId:null, opId:null, text:'已要求：下次点名这一席时开新会话。' })
        break
      case 'auto':
        if (!seats.includes(cmd.seat) || typeof cmd.enabled !== 'boolean') throw error('请提供有效席位和主动发言设置。',400)
        if (view.auto[cmd.seat] !== cmd.enabled) {
          commit({ kind:'auto', seat:cmd.seat, taskId:null, opId:null, enabled:cmd.enabled,
            text:cmd.enabled ? '已开启：Yan 在房间里发言时，这一席会看到并可主动回应。' : '已关闭：这一席只在被点名或接力时发言。' })
        }
        break
      case 'credits':
        if (!seats.includes(cmd.seat) || typeof cmd.allow !== 'boolean') throw error('请提供有效席位和额度设置。',400)
        if (view.credits[cmd.seat] !== cmd.allow) {
          commit({ kind:'credits', seat:cmd.seat, taskId:null, opId:null, allow:cmd.allow,
            text:cmd.allow ? '已允许：订阅额度用完后继续使用 credits。' : '已关闭：订阅额度用完后不使用 credits。' })
          lastChecks.delete(cmd.seat)
        }
        break
      case 'ask':
      case 'start': {
        if (!textValue(cmd.text)) throw error('请输入任务原文。',400)
        const single = cmd.type === 'ask'
        if (single && !seats.includes(cmd.seat)) throw error('请选择要提问的席位。',400)
        const separateAsk = single && canAskAnotherSeat(view.task,cmd.seat)
        if (separateAsk) {
          // The relay waits before a seat that could not send; asking another seat runs now and returns to it.
          commit({kind:'original',seat:cmd.seat,opId:null,taskId:randomUUID(),text:cmd.text,scope:'single',afterBlockedTask:view.task.id})
          schedule()
        } else request(single ? { type:'ask', seat:cmd.seat, text:cmd.text } : { type:'start', text:cmd.text })
        break
      }
      case 'continue':
        if (!['blocked','interrupted_needs_review'].includes(view.task?.state) || view.task.opId) throw error('当前操作不能继续或重发。')
        if (view.task.scope === 'chat') throw error('群聊不会补发，请重新说一句。')
        commit({kind:'resume',text:'已确认继续尚未派发的阶段。'})
        schedule()
        break
      case 'abort':
        if (!active(view.task)) throw error('没有可中止的任务。')
        commit({kind:'abort',text:view.task.opId ? '本机停止，原提交远端结果未确认。' : '任务已中止。'})
        controller?.abort()
        if (!pending) startNext()
        break
      case 'next':
        if (active(view.task) || !view.queue.length) throw error('没有可以开始的排队请求。')
        startNext()
        break
      case 'unqueue': {
        if (!view.queue.some(entry => entry.id === cmd.id)) throw error('这条请求已不在排队中。')
        commit({ kind:'unqueued', taskId:null, seat:null, opId:null, queueRef:cmd.id, byYan:true, text:'已取消排队的请求。' })
        break
      }
      case 'access':
        if (!seats.includes(cmd.seat) || !accessLevels.includes(cmd.level)) throw error('请提供有效席位和权限。',400)
        if (cmd.level === 'ask' && !askingSeats.includes(cmd.seat)) throw error(nameOf(cmd.seat) + ' 的官方客户端在房间用的模式下不能先停下来问你，不能选“改动前问我”。',400)
        if (view.access[cmd.seat] !== cmd.level) {
          commit({ kind:'access', seat:cmd.seat, taskId:null, opId:null, level:cmd.level,
            text:{ text:'这一席只回文字。', read:'这一席可以读取工作文件夹里的文件。', write:'这一席可以读取和修改工作文件夹里的文件。',
              ask:'这一席可以读取工作文件夹里的文件；改文件和运行命令前先问 Yan。' }[cmd.level] })
          lastChecks.delete(cmd.seat)
        }
        break
      case 'workspace': {
        const path = cmd.path === '' ? null : checkWorkspace(cmd.path)
        if ((path ?? null) !== view.workspace) {
          commit({ kind:'workspace', taskId:null, seat:null, opId:null, path:path ?? defaultWorkspace, ...(path ? {} : {byDefault:true}),
            text:'工作文件夹：' + (path ?? defaultWorkspace) })
        }
        break
      }
      case 'roles': {
        const preset = rolePresets[cmd.preset]
        const order = cmd.order ?? preset?.order
        const parts = { ...(preset?.parts ?? view.roles.parts), ...(cmd.parts ?? {}) }
        if ((!preset && cmd.preset !== 'custom') || !validOrder(order) || !validParts(parts)) throw error('请提供有效的分工：2 到 3 席的接力顺序，每席一句职责（200 字以内）。',400)
        commit({ kind:'roles', taskId:null, seat:null, opId:null, preset:cmd.preset, order, parts,
          text:'接力分工：' + order.map(seat => nameOf(seat) + '（' + parts[seat].split('：')[0] + '）').join(' → ') })
        break
      }
      case 'router':
        if (!seats.includes(cmd.seat) || !textValue(cmd.model) || !textValue(cmd.effort)) throw error('请提供有效的分派席位、型号和档位。',400)
        commit({ kind:'router', taskId:null, seat:null, opId:null, ...{ seat:cmd.seat }, model:cmd.model, effort:cmd.effort,
          text:'自动分派用 ' + nameOf(cmd.seat) + ' 的 ' + cmd.model + ' / ' + cmd.effort + ' 判断。' })
        break
      case 'route': {
        // The message is kept first; the small model then decides who, if anyone, takes it.
        if (!textValue(cmd.text)) throw error('请输入内容。',400)
        if (routing) throw error('上一条消息还在自动分派，请稍候。')
        commit({ kind:'message', taskId:null, seat:null, opId:null, text:cmd.text })
        routeMessage(view.events.at(-1))
        break
      }
      case 'review': {
        if (!textValue(cmd.text)) throw error('请输入要评审的问题。',400)
        const members = seats.filter(seat => view.selections[seat])
        const chair = view.chair && view.selections[view.chair] ? view.chair : [...view.roles.order].reverse().find(seat => view.selections[seat])
        if (members.length < 2 || !chair) throw error('评审至少要两席选好了型号。',400)
        request({ type:'review', stage:'answer', text:cmd.text, members, chair })
        break
      }
      case 'chair':
        if (cmd.seat !== '' && !seats.includes(cmd.seat)) throw error('请选择评审主席。',400)
        if ((cmd.seat || null) !== view.chair) {
          commit({ kind:'chair', taskId:null, seat:null, opId:null, chair:cmd.seat || null,
            text:cmd.seat ? '评审由 ' + nameOf(cmd.seat) + ' 做主席汇总。' : '评审主席用分工顺序里的最后一席。' })
        }
        break
      case 'scene': {
        // Sent by the host with the stored scene; the browser only names the scene it wants.
        const scene = normalizeScene(cmd.scene)
        if (!scene) throw error('情景设置不完整。',400)
        commit({ kind:'scene', taskId:null, seat:null, opId:null, scene,
          text:'切换到情景' + (scene.key ? ' ' + scene.key.toUpperCase() : '') + '：' + scene.name + '（' + sceneModes[scene.mode] + '）' })
        // A scene with models changes each listed seat's choice, openly and on the record.
        for (const [seat, choice] of Object.entries(scene.models ?? {})) {
          if (!equalChoice(view.selections[seat], choice)) commit({ kind:'selection', seat, taskId:null, opId:null, selection:choiceOf(choice), text:'情景 ' + scene.name + ' 的型号选择。' })
        }
        break
      }
      case 'say': {
        // What Yan writes in the room: a message that opens with @seat goes to that seat alone; anything else
        // is answered the way the current scene says.
        if (!textValue(cmd.text)) throw error('请输入内容。',400)
        const seat = addressedSeat(cmd.text, aliases())
        if (seat) { request({ type:'ask', seat, text:cmd.text }); break }
        const scene = view.scene ?? defaultScene
        const members = scene.members.filter(name => view.selections[name])
        if (scene.mode === 'chat' || scene.mode === 'round') {
          if (!members.length) throw error('这个情景里还没有选好型号的席位。',400)
          request(scene.mode === 'chat' ? { type:'chat', text:cmd.text, members } : { type:'round', text:cmd.text, members, scene:true })
        } else if (scene.mode === 'relay') request({ type:'start', text:cmd.text })
        else if (scene.mode === 'review') return dispatch({ type:'review', text:cmd.text, revision:cmd.revision })
        else return dispatch({ type:'route', text:cmd.text, revision:cmd.revision })
        break
      }
      case 'fallback':
        if (typeof cmd.enabled !== 'boolean') throw error('请提供转交设置。',400)
        if (view.fallback !== cmd.enabled) {
          commit({ kind:'fallback', taskId:null, seat:null, opId:null, enabled:cmd.enabled,
            text:cmd.enabled ? '某席额度用完时，自动转交给下一席。' : '某席额度用完时停下，不自动转交。' })
        }
        break
      case 'approve': {
        const entry = approvals.get(cmd.id)
        if (!entry || typeof cmd.allow !== 'boolean') throw error('这个请求已经处理过或已失效。',404)
        entry.settle(cmd.allow, (cmd.allow ? '已允许 ' : '已拒绝 ') + nameOf(entry.seat) + '：' + entry.summary, 'yan')
        break
      }
      case 'steer': {
        if (!textValue(cmd.text)) throw error('请输入要补充的内容。',400)
        const current = [...lives.values()].filter(entry => entry.taskId === view.task?.id)
        if (!current.length) throw error('现在没有正在回复的席位。')
        // Every seat replying right now gets the words: mid-reply where it can take them, otherwise right after.
        for (const entry of current) {
          if (typeof entry.steer === 'function' && await entry.steer(cmd.text)) {
            commit({ kind:'steered', taskId:null, seat:null, opId:null, aboutOp:entry.opId, toSeat:entry.seat, by:'yan', note:cmd.text,
              text:'在 ' + nameOf(entry.seat) + ' 回复途中补充：' + cmd.text })
          } else {
            commit({ kind:'queued', taskId:null, seat:null, opId:null, front:true, hop:0, request:{ type:'ask', seat:entry.seat, text:'（补充上一条）' + cmd.text },
              text:'补充给 ' + nameOf(entry.seat) + '：这一席不能中途接收，会在这一轮结束后发出' })
          }
        }
        break
      }
      case 'undo': {
        if (view.task && ['ready','running'].includes(view.task.state)) throw error('有任务在进行，等它结束再撤销。')
        const source = view.events.find(e => e.event_id === cmd.ref && e.files?.changed?.length)
        if (!source) throw error('这条记录没有可撤销的改动。',404)
        if (view.undone.includes(source.event_id)) throw error('这一轮的改动已经撤销过了。')
        const { workspace, before, after, changed } = source.files
        if (!cmd.force) {
          const later = await snapshots.edited(workspace, after, changed)
          if (later.length) throw error('这些文件在那之后又改过：' + later.slice(0, 10).join('、') + (later.length > 10 ? ' 等 ' + later.length + ' 个' : '') + '。要覆盖这些改动，请选“仍然撤销”。')
        }
        await snapshots.restore(workspace, before, changed)
        commit({ kind:'undone', taskId:null, seat:null, opId:null, ref:source.event_id, files:changed,
          text:'已撤销 #' + source.seq + ' 的改动（' + changed.length + ' 个文件）。' })
        break
      }
      case 'remember':
        if (!validNote(cmd.text)) throw error('记忆需要 1 到 ' + memoryLimit + ' 个字的一行。',400)
        remember([cmd.text.trim()], 'yan')
        break
      case 'forget': {
        const item = view.memory.find(entry => entry.id === cmd.id)
        if (!item) throw error('找不到这条记忆。',404)
        commit({ kind:'memory', taskId:null, seat:null, opId:null, action:'remove', ref:item.id, text:'不再记住：' + item.note })
        writeMemory()
        break
      }
      case 'export': {
        if (!['all','new'].includes(cmd.since)) throw error('请选择导出全部还是上次之后的记录。',400)
        const since = cmd.since === 'new' ? view.events.findLast(e => e.kind === 'exported')?.seq ?? 0 : 0
        const { text, count } = exportMarkdown(since)
        if (!count) throw error('上次导出之后没有新的记录。',409)
        const now = new Date(), two = n => String(n).padStart(2, '0')
        const stamp = now.getFullYear() + two(now.getMonth() + 1) + two(now.getDate()) + '-' + two(now.getHours()) + two(now.getMinutes()) + two(now.getSeconds())
        const folder = join(directory, 'exports')
        mkdirSync(folder, { recursive: true, mode: 0o700 })
        const path = join(folder, '纪要-' + stamp + '.md')
        writeFileSync(path, text, { mode: 0o600 })
        commit({ kind:'exported', taskId:null, seat:null, opId:null, path, since, count, text:'已导出纪要（' + count + ' 条）：' + path })
        break
      }
      case 'mentions':
        if (typeof cmd.enabled !== 'boolean') throw error('请提供互相点名设置。',400)
        if (view.mentions !== cmd.enabled) {
          commit({ kind:'mentions', taskId:null, seat:null, opId:null, enabled:cmd.enabled,
            text:cmd.enabled ? '已允许席位之间互相点名（每条链最多 ' + mentionLimit + ' 跳）。' : '已关闭席位之间的互相点名。' })
        }
        break
      default: throw error('不支持的房间操作。',400)
    }
    return snapshot()
  }
  return {
    snapshot, dispatch, whenIdle,
    setTitle(name) { title = typeof name === 'string' ? name : null },
    async disconnect() { interrupt(); await whenIdle(); return snapshot() },
    async close() {
      if (closing) return
      closing = true
      try { interrupt(); await whenIdle() } finally { db.close() }
    },
  }
}

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { constants, closeSync, lstatSync, mkdirSync, openSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSnapshots } from './snapshots.mjs'
import { defaultScene, normalizeScene, sceneModes } from './scenes.mjs'
import { checkFolders, folderLimit } from './folders.mjs'
import { createAttachments } from './attachments.mjs'
import { defaultContext, normalizeContext, readSummary, summaryLimit, summaryPrompt } from './summary.mjs'
import { isDue, isSeat, nextRun, normalizeSchedule, scheduleLimit } from './schedules.mjs'
import { addWorktree, commitWorktree, mergeBranch, pullRequest, removeWorktree, worktreeChanges } from './git.mjs'
import { describeEvent, hookBodyLimit, isGithub, markOf, normalizeTrigger, triggerKinds, triggerLimit } from './triggers.mjs'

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
// The room's folders an access covers (a task worktree stands in for the main folder but counts as it).
const foldersOf = access => access?.roomFolders ?? access?.folders ?? (access?.workspace ? [access.workspace] : [])
const sameAccess = (a, b) => (a?.level ?? 'text') === (b?.level ?? 'text') && foldersOf(a).join('\n') === foldersOf(b).join('\n') && (a?.web === true) === (b?.web === true) &&
  (a?.desktopMemory === true) === (b?.desktopMemory === true) && (a?.memoryFolders ?? []).join('\n') === (b?.memoryFolders ?? []).join('\n')
// Seats that can bring Yan's memory from their own desktop app (read only; see each seat). Claude's memory is kept
// per project folder, so a seat with the switch on is also told the room's folders (memoryFolders).
export const desktopMemorySeats = Object.freeze(['codex', 'claude'])
// Checking by another seat: off (only when Yan asks), auto (every task that changed files), strict (auto, and a
// task's worktree is not merged until another seat has passed it).
export const verifyModes = Object.freeze(['off', 'auto', 'strict'])
// Seats whose official client can predict Yan's next message: Claude Code's prompt suggestions, and Codex's
// prediction-mode fork. agy has nothing of the kind.
export const suggestSeats = Object.freeze(['claude', 'codex'])
const verdictWords = { passed: '通过', failed: '不通过', unclear: '没有给出明确结论' }
// Talking a plan through until everyone agrees. A reply that puts forward a plan carries it between a line
// "【方案】" and a line "【方案结束】"; every reply ends with a line "立场：同意" or "立场：修改". The plan in force
// is the latest one put forward; it is settled when every other member's latest word on it is 同意.
export const consensusRounds = 4, consensusLimit = 12
export function planIn(text) {
  const lines = String(text ?? '').split('\n')
  const start = lines.findIndex(line => /^[\s>*#]*【方案】\s*\**\s*$/.test(line))
  if (start < 0) return null
  let end = lines.findIndex((line, i) => i > start && /^[\s>*#]*【方案结束】/.test(line))
  if (end < 0) end = lines.findIndex((line, i) => i > start && /^[\s>*#-]*\**\s*立场\s*[:：]/.test(line))
  const body = lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim()
  return body ? body.slice(0, 20000) : null
}
export function stanceIn(text) {
  const all = [...String(text ?? '').matchAll(/^[\s>*#-]*\**\s*立场\s*[:：]\s*\**\s*(同意|修改)/gm)]
  return all.length ? (all.at(-1)[1] === '同意' ? 'agree' : 'change') : null
}
const validDeliberation = (value, taskId) => value && typeof value === 'object' && textValue(value.root) && Number.isInteger(value.round) && value.round >= 1 &&
  Number.isInteger(value.max) && value.max >= value.round && value.max <= consensusLimit && (value.round > 1 || value.root === taskId)
const deliberationStates = ['agreed', 'stalled', 'adopted', 'dropped', 'executed', 'reopened']
// Running totals of what each seat's adopted replies cost in this room, from the receipts in the ledger.
const noUsage = () => ({ runs: 0, input: 0, output: 0, thinking: 0, cacheRead: 0, fiveHour: 0, weekly: 0, credits: 0 })
function addUsage(total, seat, route) {
  const number = value => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
  total.runs++
  // Neon's receipts from before its tokens were counted per turn hold the whole conversation's figures; left out.
  if (seat !== 'neon' || Number.isFinite(route?.modelCalls)) {
    total.input += number(route?.tokensInput); total.output += number(route?.tokensOutput)
    total.thinking += number(route?.tokensThinking); total.cacheRead += number(route?.tokensCacheRead)
  }
  total.fiveHour = Math.round((total.fiveHour + number(route?.quotaUsedFiveHour)) * 100) / 100
  total.weekly = Math.round((total.weekly + number(route?.quotaUsedWeekly)) * 100) / 100
  total.credits = Math.round((total.credits + number(route?.creditsUsed)) * 100) / 100
}
// The changed files of a turn, per folder. Older records kept one folder at the top level.
export const fileSets = files => files?.sets ?? (files?.workspace ? [{ workspace: files.workspace, before: files.before, after: files.after, changed: files.changed ?? [] }] : [])
const revertKey = (ref, folder, path) => ref + '\n' + folder + '\n' + path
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
  return entries.length && entries.length <= 40 ? Object.fromEntries(entries) : null
}
const refsEqual = (a,b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v,i) => v === b[i])

const error = (message, status = 409) => Object.assign(new Error(message), { status, statusCode: status })
const blocked = (seat, code, reason) => ({ provider: seat, state: 'blocked', code, reason, facts: {} })

// The ledger is kept in SQLite's write-ahead mode, so other local programs (Pacer Plus, sqlite3) can read it
// while the room is open. That there is only one writer is kept by a lock held on a small file beside it.
function openLedger(directory, mode) {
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
function apply(view, event, mode) {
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

export async function openRoom({ directory, providers, mode = 'local', onChange, onRun, profile, github = mode === 'local' ? { pullRequest } : null }) {
  // Display names come from the shared profile (Yan may rename seats); the built-in names are the fallback.
  const shown = () => { try { return { ...names, ...(profile?.names?.() ?? {}) } } catch { return { ...names } } }
  const nameOf = seat => shown()[seat] ?? seat
  // What Claude's desktop-memory switch finds for the room's folders, as one sentence (read only, no model call).
  const memoryFound = () => { try { return providers.claude?.desktopMemory?.([...view.folders]) ?? '' } catch { return '' } }
  const aliases = () => Object.fromEntries(seats.map(seat => [seat, [shown()[seat]]]))
  if (!['local', 'protocol-fixture'].includes(mode)) throw error('不支持的房间模式。', 400)
  const { db, lock } = openLedger(directory, mode)
  const shut = () => { try { db.close() } finally { try { lock.close() } catch {} } }
  let view = { selections: bySeat(null), credits: bySeat(false), auto: bySeat(false), access: bySeat('text'),
    folders: [], mentions: false, roles: structuredClone(defaultRoles), router: { ...defaultRouter }, memory: [], undone: [], reverted: [], revised: [],
    context: { ...defaultContext }, summarizer: { ...defaultRouter }, summary: null, schedules: [], isolation: 'none', worktrees: {}, preview: { command: '', url: '' },
    web: bySeat(false), desktopMemory: bySeat(false), autoResume: false, triggers: [], verify: 'off', verdicts: {}, suggest: null, deliberations: {}, usage: Object.fromEntries(seats.map(seat => [seat, noUsage()])),
    fallback: false, chair: null, scene: structuredClone(defaultScene), queue: [], events: [], task: null }
  const defaultWorkspace = join(directory, 'workspace')
  const snapshots = createSnapshots(join(directory, 'snapshots.git'))
  // Snapshots older than thirty days are forgotten when the room opens (in the background; a failure changes nothing).
  snapshots.prune().catch(() => {})
  // Folders already reported in this run for having files too big to snapshot, so it is said once, not every turn.
  const toldBig = new Set()
  // Undo and diffs need both snapshots of a turn; after thirty days they are gone.
  const stillKept = async sets => {
    for (const set of sets) for (const id of [set.before, set.after]) {
      if (!(await snapshots.known(id))) throw error('这一轮的快照已经过期（快照保留 30 天），不能再对比或撤销。', 410)
    }
  }
  const attachments = createAttachments(directory)
  // Summaries being written now (not in the ledger until done).
  let summarizing = null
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
  // The latest percentage each seat reported to Pacer in its current or last run (not in the ledger).
  const progress = new Map()
  // Where the current command came from when it was not the Mac itself (a paired phone). Yan's records made while
  // handling it say so. Work that goes on afterwards (the seats' replies, the queue) is started outside it.
  const origin = new AsyncLocalStorage()
  // A seat's prediction of what Yan will say next, shown as a suggestion in the input box. Never in the ledger,
  // never sent by itself; it goes when Yan says anything.
  let suggestion = null, awaitingSuggestion = null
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
  } catch (cause) { shut(); throw cause }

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
      if (['original', 'message'].includes(change.kind)) { suggestion = null; awaitingSuggestion = null }
      const seq = next.events.length + 1
      const event = { seq, event_id: 'evt-' + seq, taskId: next.task?.id ?? null,
        seat: next.task?.seat ?? null, opId: next.task?.opId ?? null, ...change }
      event.at ??= new Date().toISOString()
      const via = origin.getStore()
      event.actor = ['memory','approval','approval_result','steered'].includes(event.kind) ? event.by ?? 'yan'
        : ['queued','original'].includes(event.kind) && event.mentionedBy ? event.mentionedBy.seat
        : ['message','original','selection','credits','auto','access','workspace','mentions','roles','router','resume','abort','queued','exported','fallback','chair','scene',
          'folders','reverted','revised','context','schedules','isolation','preview','plan_dropped','web','desktopmemory','autoresume','triggers','verifymode','requeued','suggestmode'].includes(event.kind) || (event.kind === 'worktree' && event.action !== 'created') ||
          (event.kind === 'session' && !event.auto) || (event.kind === 'unqueued' && event.byYan) ? 'yan'
        : ['artifact','handoff'].includes(event.kind) ? event.seat : 'system'
      if (via && event.actor === 'yan') event.via = via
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
  try { interrupt() } catch (cause) { shut(); throw cause }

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
  const roomFolders = () => view.folders.length ? [...view.folders] : [defaultWorkspace]
  const memoryAccess = seat => view.desktopMemory[seat] !== true ? {} : { desktopMemory: true, ...(seat === 'claude' ? { memoryFolders: [...view.folders] } : {}) }
  // A task with its own worktree works there instead of the main folder; the other folders stay as they are.
  function accessOf(seat, task = view.task) {
    const level = view.access[seat] ?? 'text'
    const web = { ...(view.web[seat] === true ? { web: true } : {}), ...memoryAccess(seat) }
    if (level === 'text') return { level, ...web }
    const folders = roomFolders()
    // A seat checking another task's work looks at that task's worktree.
    const tree = task ? view.worktrees[task.verifies ?? task.id] : null
    const effective = tree?.state === 'created' ? [tree.path, ...folders.slice(1)] : folders
    return { level, workspace: effective[0], folders: effective, ...(tree?.state === 'created' ? { roomFolders: folders } : {}), ...web }
  }
  // Tasks whose message Yan rewrote: their replies no longer count as room context.
  const revisedTasks = () => new Set(view.events.filter(e => e.kind === 'original' && view.revised.includes(e.event_id)).map(e => e.taskId))
  const withFiles = e => e.attachments?.length && ['original', 'message'].includes(e.kind)
    ? e.text + '\n（附件：' + e.attachments.map(item => item.name).join('、') + '）' : e.text
  // Everything said in the room after a point, as plain lines (Yan's words and the seats' replies).
  function allLines(afterSeq, { taskId = null, skipOwnRepliesOf = null, upTo = Infinity } = {}) {
    const all = []
    const dropped = revisedTasks()
    for (const e of view.events) {
      if (e.seq <= afterSeq || e.seq > upTo || (taskId && e.taskId === taskId) || dropped.has(e.taskId) || view.revised.includes(e.event_id)) continue
      if (e.kind === 'message') all.push({ seq:e.seq, author:'yan', text:withFiles(e) })
      else if (e.kind === 'original' && e.fromMessage) continue
      else if (e.kind === 'original') all.push({ seq:e.seq, author:e.mentionedBy?.seat ?? 'yan', ...(e.scope === 'round' || e.scope === 'chat' ? {} : { to:e.scope === 'single' ? e.seat : 'relay' }),
        text:e.verifies ? '（请这一席验收另一席完成的工作）' : withFiles(e) })
      else if (e.kind === 'artifact' && !e.passed && e.seat !== skipOwnRepliesOf) all.push({ seq:e.seq, author:e.seat, text:e.text })
    }
    return all
  }
  // What was said in the room outside the current task, as plain lines for a seat that was not addressed.
  // A new session gets the room summary (when there is one) and the lines after it, up to the room's limits.
  function roomLines(taskId, afterSeq, skipOwnRepliesOf) {
    const summary = view.summary && afterSeq < view.summary.upTo ? view.summary : null
    const all = allLines(summary ? summary.upTo : afterSeq, { taskId, skipOwnRepliesOf })
    const lines = []
    let size = 0
    for (const line of all.reverse()) {
      const text = line.text.length > 4000 ? line.text.slice(0,4000) + '…（已截断）' : line.text
      if (lines.length >= view.context.lines || size + text.length > view.context.chars) break
      size += text.length
      const { seq, ...rest } = line
      lines.unshift({ ...rest, text })
    }
    return { lines, omitted: all.length - lines.length, ...(summary ? { summary: { upTo: summary.upTo, text: summary.text } } : {}) }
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
      workspaceInUse: roomFolders()[0], workspaceIsDefault: !view.folders.length, foldersInUse: roomFolders(),
      contextUse: Object.fromEntries(seats.map(seat => [seat, contextUseOf(seat)])),
      unsummarized: allLines(view.summary?.upTo ?? 0).length,
      summarizing: summarizing ? { ...summarizing } : null,
      pendingPlan: pendingPlan(), pendingConsensus: pendingConsensus(),
      scheduleTimes: Object.fromEntries(view.schedules.map(item => [item.id, scheduleTimes(item)])),
      pendingWorktrees: Object.values(view.worktrees).filter(tree => tree.state === 'created' && !(active(view.task) && view.task.id === tree.task)),
      board: board(), triggerKinds,
      progress: Object.fromEntries(seats.map(seat => [seat, progress.has(seat) ? { ...progress.get(seat) } : null])),
      suggestion: suggestion ? { ...suggestion } : null, suggestSeats,
      // True while the room is still at work on something that follows a task (handing on, asking for a check).
      working: Boolean(pending),
      suggestionPending: Boolean(awaitingSuggestion && Date.now() < awaitingSuggestion.until),
      routing: routing ? { ...routing } : null, presets: rolePresets }
  }
  // Where a finished task stands with the other seats: being checked now, or the last verdict on it.
  function verdictOf(taskId) {
    if (view.task && active(view.task) && view.task.verifies === taskId) return { state: 'checking', by: view.task.seat }
    const waiting = view.queue.find(entry => entry.request.verifies === taskId)
    if (waiting) return { state: 'checking', by: waiting.request.seat }
    return view.verdicts[taskId] ? { ...view.verdicts[taskId] } : null
  }
  // The room's tasks as a board: waiting in line, running, waiting for Yan, waiting to be checked by another
  // seat, not passed, done, stopped. The checks themselves are folded into the task they check.
  function board() {
    const tasks = []
    const shown = view.events.filter(e => e.kind === 'original' && !e.verifies && !(e.scope === 'review' && e.stage !== 'answer') && !(e.consensus && e.consensus.round > 1)).slice(-40)
    const byTask = new Map(shown.map(e => [e.taskId, []]))
    for (const e of view.events) if (e.taskId && byTask.has(e.taskId)) byTask.get(e.taskId).push(e)
    for (const e of shown) {
      const mine = byTask.get(e.taskId)
      const current = view.task?.id === e.taskId ? view.task : null
      const ended = mine.findLast(x => ['complete', 'abort'].includes(x.kind))
      const replies = mine.filter(x => x.kind === 'artifact' && !x.passed)
      const changed = replies.reduce((count, x) => count + (x.files?.changed?.length ?? 0), 0)
      const verdict = verdictOf(e.taskId)
      // Work that did not pass and was sent back: once the redone work passes, the first task is settled too.
      const redo = verdict?.state === 'failed' ? shown.findLast(x => x.fixes === e.taskId) : null
      const redone = redo ? verdictOf(redo.taskId)?.state === 'passed' : false
      // A deliberation is one card: talking while any of its rounds runs or waits in line, then waiting for Yan.
      const talk = e.consensus ? view.deliberations[e.taskId]?.state ?? null : null
      const talking = Boolean(e.consensus) && ((view.task && active(view.task) && view.task.consensus?.root === e.taskId) || view.queue.some(entry => entry.request.consensus?.root === e.taskId))
      const state = e.consensus && (talking || talk) ? (talking ? 'running' : ['agreed', 'adopted', 'stalled'].includes(talk) ? 'waiting' : talk === 'dropped' ? 'stopped' : 'done')
        : current && ['ready', 'running'].includes(current.state) ? 'running' : current && active(current) ? 'waiting'
        : !ended || ended.kind === 'abort' ? 'stopped' : redone ? 'done' : verdict?.state === 'failed' ? 'failed'
        : verdict?.state === 'checking' || verdict?.state === 'unclear' || (changed > 0 && view.verify !== 'off' && verdict?.state !== 'passed') ? 'verify' : 'done'
      const fixed = e.fixes ? view.events.find(x => x.kind === 'original' && x.taskId === e.fixes) : null
      tasks.push({ id: e.taskId, ref: e.event_id, seq: e.seq, at: e.at ?? null, text: fixed ? '按验收意见修改 #' + fixed.seq + '：' + fixed.text.slice(0, 120) : e.text.slice(0, 160), scope: e.scope ?? 'relay',
        seats: e.scope === 'single' ? [e.seat] : e.members ?? e.order ?? seats, authors: [...new Set(replies.map(x => x.seat))], state, changed, replies: replies.length,
        verdict, ...(e.plan === true ? { plan: true } : {}), ...(e.fixes ? { fixes: e.fixes } : {}), ...(e.consensus ? { consensus: talking ? 'talking' : talk ?? 'talking' } : {}), ...(redo ? { redo: { seq: redo.seq, passed: redone } } : {}),
        ...(view.worktrees[e.taskId]?.state === 'created' ? { worktree: true } : {}), ...(current && !['ready', 'running'].includes(current.state) ? { reason: current.reason ?? '' } : {}) })
    }
    return { tasks, queue: view.queue.map(entry => ({ id: entry.id, type: entry.request.type, seat: entry.request.seat ?? null,
      text: entry.request.verifies ? '验收另一席完成的工作' : entry.request.text.slice(0, 160), ...(entry.request.verifies ? { verifies: entry.request.verifies } : {}) })) }
  }
  // A light summary for the host: what this room is doing and what in it waits for Yan. No provider is asked.
  function status() {
    const task = view.task
    return { revision: view.events.length, busy: Boolean(task && ['ready', 'running'].includes(task.state)) || Boolean(routing),
      task: task && active(task) ? { id: task.id, state: task.state, scope: task.scope ?? 'relay', seat: task.seat ?? null } : null,
      queue: view.queue.length, approvals: approvals.size, plan: Boolean(pendingPlan() || pendingConsensus()),
      worktrees: Object.values(view.worktrees).filter(tree => tree.state === 'created' && !(active(task) && task.id === tree.task)).length,
      schedules: view.schedules.filter(item => item.enabled).length, triggers: view.triggers.filter(item => item.enabled).length,
      // For the activity file: who is replying here right now, the last task that ended, and each seat's totals.
      lives: [...lives.values()].map(entry => ({ seat: entry.seat, opId: entry.opId, startedAt: entry.startedAt ?? null, chars: entry.text.length,
        progress: progress.get(entry.seat)?.opId === entry.opId ? { percent: progress.get(entry.seat).percent, at: progress.get(entry.seat).at } : null })),
      finished: lastFinished(), usage: structuredClone(view.usage) }
  }
  // The last task that completed, was stopped half-way or was cancelled: which one, how, by whom. No text.
  function lastFinished() {
    const end = view.events.findLast(e => ['complete', 'abort', 'interrupted'].includes(e.kind) && e.taskId)
    if (!end) return null
    const original = view.events.find(e => e.kind === 'original' && e.taskId === end.taskId)
    const answered = [...new Set(view.events.filter(e => e.kind === 'artifact' && e.taskId === end.taskId && !e.passed).map(e => e.seat))]
    return { taskId: end.taskId, state: { complete: 'completed', abort: 'aborted', interrupted: 'interrupted' }[end.kind], at: end.at ?? null, seq: original?.seq ?? null,
      scope: original?.scope ?? 'relay', seats: original?.scope === 'single' ? [original.seat] : original?.members ?? original?.order ?? seats, answered,
      ...(original?.verifies ? { check: true } : {}) }
  }
  // How full each seat's current session is, as the seat's client last reported it. Null for a seat whose
  // next turn starts a new session.
  function contextUseOf(seat) {
    const memory = seatMemory(seat)
    if (!memory) return null
    const receipt = view.events.findLast(e => e.kind === 'receipt' && e.seat === seat)
    const used = receipt?.route?.contextUsed, window = receipt?.route?.contextWindow
    return Number.isFinite(used) ? { used, window: Number.isFinite(window) ? window : null, at: receipt.at ?? null } : { used: null, window: null, at: receipt?.at ?? null }
  }
  // The latest plan Yan asked for that is finished and not yet approved or set aside.
  function pendingPlan() {
    const plan = view.events.findLast(e => e.kind === 'original' && e.plan === true)
    if (!plan || view.revised.includes(plan.event_id)) return null
    if (!view.events.some(e => e.kind === 'complete' && e.taskId === plan.taskId)) return null
    if (view.events.some(e => (e.kind === 'original' && e.fromPlan === plan.event_id) || (e.kind === 'plan_dropped' && e.ref === plan.event_id))) return null
    const replies = view.events.filter(e => e.kind === 'artifact' && e.taskId === plan.taskId && !e.passed)
    return replies.length ? { ref: plan.event_id, seq: plan.seq, text: plan.text, plans: replies.map(e => ({ seat: e.seat, seq: e.seq })) } : null
  }
  function scheduleTimes(item) {
    const lastRun = view.events.findLast(e => e.kind === 'scheduled' && e.ref === item.id)?.at ?? null
    return { lastRun, next: nextRun(item, { lastRun, created: item.created }) }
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
    // A plan is only words too: nothing is touched until Yan approves it.
    const textOnly = Boolean(member) || (view.task.scope === 'round' && view.task.chat === true) || view.task.plan === true
    // A seat checking another seat's work reads; it does not change what it is checking.
    const verifying = Boolean(view.task.verifies)
    // So does a seat that is talking a plan through: nothing is done until the plan is settled and Yan approves it.
    const deliberating = view.task.scope === 'round' && Boolean(view.task.consensus)
    const accessFor = () => {
      if (textOnly) return { level: 'text', ...(view.web[seat] === true ? { web: true } : {}), ...memoryAccess(seat) }
      const own = accessOf(seat)
      return (verifying || deliberating) && ['write', 'ask'].includes(own.level) ? { ...own, level: 'read' } : own
    }
    // With worktree isolation, the first seat that may write in this task gets the task its own worktree.
    if (!textOnly && !verifying && !deliberating && view.isolation === 'worktree' && ['write', 'ask'].includes(view.access[seat]) && !view.worktrees[taskId]) await isolate(taskId)
    signal.throwIfAborted()
    // The seat chosen to predict Yan's next message is told so when it is started (its client needs it at start-up).
    const predicts = view.suggest === seat && !verifying && !deliberating && view.task.plan !== true
    const access = { ...accessFor(), ...(predicts ? { suggest: true } : {}) }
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
    // Everyone else already agrees with the plan in force: its author has nothing left to answer.
    if (deliberating && deliberation(view.task.consensus.root)?.agreed) {
      commit({ kind:'skipped', settled:true, text:'不用再发言：其余席位都已同意当前方案。' }); return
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
        text:original.text,scope:deliberating ? 'consensus' : view.task.scope ?? 'relay',allowCredits,resumeSessionId,access,signal }),signal)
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
    // A seat that may write gets a snapshot of each folder first, so this turn's changes can be seen and undone file by file.
    const writes = ['write','ask'].includes(access.level) && access.folders?.length
    const befores = []
    if (writes) for (const folder of access.folders) {
      // Without a snapshot the turn still runs, but Yan is told that this turn's changes there cannot be undone.
      try {
        const taken = await snapshots.takeDetailed(folder, 'before ' + opId)
        befores.push({ workspace: folder, before: taken.id })
        if (taken.skipped && !toldBig.has(folder)) {
          toldBig.add(folder)
          commit({ kind:'notice', taskId:null, seat:null, opId:null, text:folder + ' 里有 ' + taken.skipped + ' 个超过 20 MB 的文件没有进快照：这些文件被改动的话看不到对比，也不能撤销。' })
        }
      } catch (cause) {
        commit({ kind:'notice', taskId:null, seat:null, opId:null, text:'没能给 ' + folder + ' 做快照（' + (cause?.killed ? '超过两分钟没做完' : '读取文件夹出错') + '）：' + nameOf(seat) + ' 这一轮在这里的改动看不到对比，也不能撤销。' })
      }
    }
    signal.throwIfAborted()
    if (!equalChoice(selection,view.selections[seat]) || allowCredits !== (view.credits[seat] === true) || !sameAccess(access, accessFor())) {
      stop('预检期间选择或额度设置已变更，请核对后继续。'); return
    }
    // In a round, the earlier seats' replies are what this seat should see; seats that passed said nothing.
    const handoffs = member ? [] : reviewing ? reviewMaterial(view.task) : deliberating ? consensusMaterial(view.task) : events.filter(event => event.kind === 'artifact' && !event.passed).map(event => ({
      seat:event.seat, opId:event.opId, nativeSessionId:event.nativeSessionId, text:event.text, eventId:event.event_id,
    }))
    const inputs = [original.event_id, ...handoffs.map(h => h.eventId)]
    // A continued session only needs what happened since its last turn; a new one gets the recent room record.
    const context = mode !== 'local' ? undefined : resumed ? roomLines(taskId, memory.seenThrough, seat) : roomLines(taskId, 0, null)
    commit({ kind:'dispatch', opId, selection, text:'已登记本次派发意图。', refs:inputs, ...(allowCredits ? {allowCredits} : {}),
      ...(member ? {seat} : {}), ...(personaKey(seat) ? {persona:personaKey(seat)} : {}),
      ...(resumed ? {resumed} : {}), ...(context?.lines.length ? {contextLines:context.lines.length} : {}),
      ...(access.level !== 'text' || access.web || access.desktopMemory ? {access} : {}),
      ...(boundSession ? {nativeSessionId:boundSession,selectionEvidence:preflightEvidence} : {}) })
    const dispatchId = view.events.at(-1).event_id
    const startedAt = view.events.at(-1).at
    // One line per run for other local programs (see runs.mjs): what ran and what it cost, never what was said.
    let reported = false
    const ran = (state, facts = {}) => {
      if (reported || !onRun) return
      reported = true
      try { onRun({ seat, opId, taskId, scope:view.task?.scope ?? 'relay', state, model:selection.model, effort:selection.effort, sessionId:boundSession, startedAt,
        finishedAt:new Date().toISOString(), access:access.level, web:access.web === true, desktopMemory:access.desktopMemory === true, ...facts }) } catch {}
    }
    // Yan may stop this one reply without stopping the rest of the task (in a simultaneous chat) or the task.
    const own = new AbortController()
    const forward = () => own.abort(signal.reason)
    if (signal.aborted) own.abort(signal.reason)
    else signal.addEventListener('abort', forward, { once: true })
    progress.delete(seat)
    lives.set(opId, { opId, seat, taskId, text:'', steer:null, startedAt, stop: () => own.abort(new Error('stopped_by_yan')) })
    // The percentage the seat reports to Pacer is kept for the activity file too.
    const onProgress = percent => {
      if (closing || fault || !Number.isFinite(percent)) return
      progress.set(seat, { percent: Math.max(0, Math.min(100, Math.round(percent))), at: new Date().toISOString(), opId })
      changed()
    }
    const onText = text => { const entry = lives.get(opId); if (entry && typeof text === 'string') entry.text = text.slice(-200000) }
    // Files attached to Yan's message, as the seat's client takes them (read now, never kept in the ledger).
    let files_ = []
    try { files_ = attachments.forSeat(original.attachments ?? []) } catch { files_ = [] }
    const revisedFrom = original.revises ? view.events.find(e => e.event_id === original.revises) : null
    let result, stoppedByYan = false
    try {
      result = await cancellable(() => execute({ taskId, opId, text:original.text, handoffs, selection: structuredClone(selection),
        ...(files_.length ? { attachments: files_ } : {}), ...(view.task.plan ? { plan: true } : {}),
        ...(revisedFrom ? { revised: { text: revisedFrom.text } } : {}),
        scope:deliberating ? 'consensus' : view.task.scope ?? 'relay', ...(context ? {context} : {}), access,
        roles: view.task.scope ? undefined : { order: view.task.order ?? seats, parts: { ...view.roles.parts, ...(view.task.parts ?? {}) } },
        review: reviewing ? { stage: view.task.stage, chair: view.task.chair, count: view.task.members.length }
          : deliberating ? { stage: 'consensus', round: view.task.consensus.round, max: view.task.consensus.max, count: view.task.members.length } : undefined,
        mentions: view.mentions && !deliberating && ['single','round'].includes(view.task.scope) && (view.task.hop ?? 0) < mentionLimit,
        ...(view.task.mentionedBy ? {askedBy:view.task.mentionedBy.seat} : {}), onText, onProgress, signal: own.signal,
        ...(predicts ? { onSuggestion: text => {
          // Kept only while this is still the latest thing in the room.
          if (closing || fault || typeof text !== 'string' || !text.trim() || view.task?.id !== taskId) return
          suggestion = { text: text.trim().slice(0, 500), seat, taskId, at: new Date().toISOString() }
          awaitingSuggestion = null
          changed()
        } } : {}),
        approve: request => askYan(seat, opId, request, own.signal),
        persona: personaOf(seat), names: shown(),
        onSteerReady: fn => { const entry = lives.get(opId); if (entry && typeof fn === 'function') entry.steer = fn },
        memory: { notes: view.memory.filter(item => !resumed || item.seq > memory.seenThrough).map(({ note, by }) => ({ note, by })), fresh: !resumed },
        // After a pause or abort, the seat reports whether its CLI confirmed that the turn stopped.
        onStopped: (confirmed, note) => {
          if (closing || fault) return
          try { commit({ kind:'notice', taskId:null, seat:null, opId:null, aboutOp:opId,
            text:nameOf(seat) + (typeof note === 'string' && note ? note : confirmed ? ' 的官方客户端确认已停止被取消的这一轮。' : ' 的官方客户端没有确认是否停止被取消的这一轮。') }) } catch {}
        } }), own.signal)
    } catch (cause) {
      if (signal.aborted || !own.signal.aborted) throw cause
      stoppedByYan = true
    } finally { lives.delete(opId); signal.removeEventListener('abort', forward) }
    // What changed in the folders during the turn, whether or not the reply is adopted.
    let files = null
    const sets = []
    for (const { workspace, before } of befores) {
      try {
        const after = await snapshots.take(workspace, 'after ' + opId)
        const changed = await snapshots.changes(workspace, before, after)
        if (changed.length) sets.push({ workspace, before, after, changed: changed.slice(0, 200) })
      } catch {}
    }
    if (sets.length) files = { sets, changed: sets.flatMap(set => set.changed.map(file => ({ ...file, folder: set.workspace }))).slice(0, 300) }
    // A chat member's failure voids only its own answer; anywhere else the task stops.
    const fail = text => {
      ran(stoppedByYan ? 'stopped' : 'failed', { route:routeFacts(result?.route), steps:Array.isArray(result?.activity) ? result.activity.length : 0, changed:files?.changed?.length ?? 0 })
      return member ? commit({ kind:'interrupted', seat, opId, text, ...(files ? { files } : {}) }) : interrupt(text, files ? { files } : undefined)
    }
    if (stoppedByYan) {
      if (!closing && !fault) fail('已按 Yan 的要求停止 ' + nameOf(seat) + ' 的这一条回复。已经发出的消息不会重发。')
      return
    }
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
      // The checks read each client's own output; after a client update a refusal may come from a changed format.
      const now = result.route?.clientVersion
      const last = view.events.findLast(e => e.kind === 'receipt' && e.seat === seat && textValue(e.route?.clientVersion))?.route.clientVersion
      const updated = textValue(now) && last && now !== last ? '（' + nameOf(seat) + ' 的官方客户端从 ' + last + ' 升级到了 ' + now.slice(0, 40) + '，这次拒收可能与升级有关。）' : ''
      fail('席位已发出消息，但回复不能采用：' + result.stopped.slice(0,200) + '。停止交接，禁止补发。' + updated); return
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
    const done = () => {
      // The prediction comes a moment after the reply; the page keeps looking for it for half a minute.
      if (predicts && !passed && suggestion?.taskId !== taskId) awaitingSuggestion = { taskId, until: Date.now() + 30000 }
      ran('done', { route, steps:activity.length, changed:files?.changed?.length ?? 0, ...(passed ? { passed:true } : {}) })
    }
    if (member) {
      commit(artifact, receipt)
      done()
      if (!passed) remember(notesIn(replyText), seat, artifactId)
      return
    }
    commit(artifact, receipt,
      nextSeat ? { kind:'handoff', opId, toSeat:nextSeat, text:'已把结果交给下一席。', refs:[receiptId], handoff_refs:[artifactId] } :
        { kind:'complete', opId, text:view.task.scope === 'single' ? '已收到指定席位的回执。' : round ? '本轮讨论结束。'
          : reviewing ? '评审：' + reviewStages[view.task.stage] + '完成。' : notTask ? '这不是需要分工的任务，接力到此结束。' : '接力回执已收齐。',
          refs:[receiptId], handoff_refs:[artifactId], ...(notTask ? {early:true} : {}) })
    done()
    if (!passed) remember(notesIn(replyText), seat, artifactId)
  }

  // Where a deliberation stands, read from its rounds: the plan in force (the latest one put forward), what was
  // said after it, and who still has to agree. A seat that could never take part is left out.
  function deliberation(root) {
    const rounds = view.events.filter(e => e.kind === 'original' && e.consensus?.root === root)
    if (!rounds.length) return null
    const ids = new Set(rounds.map(e => e.taskId))
    const roundOf = new Map(rounds.map(e => [e.taskId, e.consensus.round]))
    const members = rounds[0].members
    const said = view.events.filter(e => e.kind === 'artifact' && ids.has(e.taskId) && !e.passed)
    let plan = null
    for (const e of said) { const text = planIn(e.text); if (text) plan = { event: e, text, round: roundOf.get(e.taskId) } }
    const after = plan ? said.filter(e => e.seq > plan.event.seq) : []
    // After Yan sends the seats back to talk (with or without a remark), what they said before no longer counts as agreement.
    const reopened = view.events.findLast(e => e.kind === 'consensus' && e.ref === root && e.state === 'reopened')?.seq ?? 0
    const stance = new Map()
    for (const e of after) if (e.seq > reopened) stance.set(e.seat, stanceIn(e.text) ?? 'change')
    const spoke = new Set(said.map(e => e.seat))
    const leftOut = seat => !spoke.has(seat) && view.events.some(e => e.kind === 'skipped' && ids.has(e.taskId) && e.seat === seat && !e.settled)
    const needed = members.filter(seat => seat !== plan?.event.seat && !leftOut(seat))
    const agreeing = needed.filter(seat => stance.get(seat) === 'agree')
    return { root, first: rounds[0], last: rounds.at(-1), members, said, plan, after, needed, agreeing, objecting: needed.filter(seat => stance.has(seat) && stance.get(seat) !== 'agree'),
      agreed: Boolean(plan) && needed.length > 0 && agreeing.length === needed.length, round: rounds.at(-1).consensus.round, max: rounds.at(-1).consensus.max }
  }
  // What a member is shown: the plan in force, then what was said about it since.
  function consensusMaterial(task) {
    const state = deliberation(task.consensus.root)
    const item = (e, part, text) => ({ seat: e.seat, opId: e.opId, nativeSessionId: e.nativeSessionId, text: text.length > 6000 ? text.slice(0, 6000) + '\n…（已截断）' : text, eventId: e.event_id, part })
    if (!state) return []
    if (!state.plan) return state.said.map(e => item(e, 'said', e.text))
    return [item(state.plan.event, 'plan', state.plan.text), ...state.after.map(e => item(e, 'said', e.text))]
  }
  // A finished round: settled, or the next round, or (after the last allowed round) stop and let Yan decide.
  function followConsensus() {
    const task = view.task
    if (!task.consensus || task.consensusFollowed) return
    task.consensusFollowed = true
    const root = task.consensus.root
    const state = deliberation(root)
    const record = (kind, text) => commit({ kind:'consensus', taskId:null, seat:null, opId:null, ref:root, state:kind, text })
    if (state.agreed) {
      record('agreed', '商议 ' + state.round + ' 轮后定稿：' + nameOf(state.plan.event.seat) + ' 执笔，' + state.agreeing.map(nameOf).join('、') + ' 同意。等你批准后执行。')
      return
    }
    if (!state.said.length) { record('stalled', '这次商议没有席位能发言，已停下。'); return }
    if (state.round >= state.max) {
      record('stalled', '商议了 ' + state.round + ' 轮还没有一致' + (state.objecting.length ? '（' + state.objecting.map(nameOf).join('、') + ' 还有不同意见）' : '') + '，停下等你决定。')
      return
    }
    commit({ kind:'queued', taskId:null, seat:null, opId:null, front:true, hop:task.hop ?? 0, text:'商议：第 ' + (state.round + 1) + ' 轮',
      request:{ type:'round', members:task.members, text:state.last.text, consensus:{ root, round:state.round + 1, max:state.max },
        ...(state.first.attachments?.length ? { attachments:state.first.attachments } : {}) } })
  }
  // The latest deliberation that waits for Yan: a settled or adopted plan to approve, or one that is stuck.
  function pendingConsensus() {
    const latest = Object.entries(view.deliberations).sort((a, b) => a[1].seq - b[1].seq).at(-1)
    if (!latest || !['agreed', 'adopted', 'stalled'].includes(latest[1].state)) return null
    const state = deliberation(latest[0])
    if (!state) return null
    const executor = seats.find(seat => ['write', 'ask'].includes(view.access[seat]) && view.selections[seat]) ?? ''
    return { ref: state.root, state: latest[1].state, seq: state.first.seq, text: state.first.text.slice(0, 400), rounds: state.round, max: state.max, members: state.members,
      plan: state.plan ? { seat: state.plan.event.seat, seq: state.plan.event.seq, round: state.plan.round, text: state.plan.text } : null,
      agreeing: state.agreeing, objecting: state.objecting, executor, limit: consensusLimit }
  }

  // Checking by another seat. The checker is never a seat that changed files in the task (or, when nothing was
  // changed, any seat that answered in it); it gets the request, the replies and the changes, reads only, and
  // ends with a verdict line the room records.
  async function verifyRequest(taskId, wanted) {
    const source = view.events.find(e => e.kind === 'original' && e.taskId === taskId)
    if (!source || source.verifies) throw error('找不到这项任务。', 404)
    if (!view.events.some(e => e.kind === 'complete' && e.taskId === taskId)) throw error('这项任务还没有完成。')
    const replies = view.events.filter(e => e.kind === 'artifact' && e.taskId === taskId && !e.passed)
    if (!replies.length) throw error('这项任务没有可以验收的回复。')
    if (verdictOf(taskId)?.state === 'checking') throw error('这项任务已经在验收了。')
    const writers = [...new Set(replies.filter(e => e.files?.changed?.length).map(e => e.seat))]
    const authors = writers.length ? writers : [...new Set(replies.map(e => e.seat))]
    if (wanted && authors.includes(wanted)) throw error('验收要换一席：' + nameOf(wanted) + ' 是这项任务的作者。', 400)
    if (wanted && !view.selections[wanted]) throw error(nameOf(wanted) + ' 还没有选型号。', 400)
    const order = [...view.roles.order, ...seats.filter(name => !view.roles.order.includes(name))].reverse()
    const seat = wanted || order.find(name => !authors.includes(name) && view.selections[name])
    if (!seat) throw error('没有可以验收的另一席：作者之外的席位都还没有选型号。')
    const cut = (text, max) => text.length > max ? text.slice(0, max) + '\n…（已截断）' : text
    const changed = replies.flatMap(e => fileSets(e.files).flatMap(set => set.changed.map(file => ({ file, set }))))
    const diffs = []
    let room = 12000
    for (const { file, set } of changed.slice(0, 12)) {
      if (room <= 0) break
      try {
        const { diff, binary } = await snapshots.diff(set.workspace, set.before, set.after, file.path)
        if (binary || !diff) continue
        const piece = cut(diff, Math.min(room, 4000))
        room -= piece.length
        diffs.push(piece)
      } catch {}
    }
    const marks = { A: '新建', M: '修改', D: '删除' }
    const text = ['请验收下面这项已经完成的工作。你不是它的作者：只按证据核对，不替作者补做，也不要修改任何文件。',
      '【原来的请求】\n' + cut(source.text, 6000),
      ...replies.map(e => '【' + nameOf(e.seat) + ' 的回复】\n' + cut(e.text, 6000) + (e.activity?.length ? '\n（动手记录：' + e.activity.slice(0, 20).join('；') + '）' : '')),
      ...(changed.length ? ['【改动的文件】\n' + changed.slice(0, 40).map(({ file, set }) => '- ' + (marks[file.status] ?? '改动') + ' ' + join(set.workspace, file.path)).join('\n')] : []),
      ...(diffs.length ? ['【改动内容（节选）】\n' + diffs.join('\n')] : []),
      '要求：\n1. 逐条对照原来的请求，说明每一条有没有做到，并给出证据：你看了哪个文件的哪一处、运行了什么命令得到什么结果；没法核实的要直说。\n' +
        '2. 只报告问题，不要动手改。\n3. 最后单独一行写结论：“验收：通过”或“验收：不通过”。不通过时，在结论前列出需要改的地方。'].join('\n\n')
    return { type:'ask', seat, text, verifies:taskId }
  }
  // A finished check: the verdict line is read from the checker's reply and recorded against the task it checked.
  function followVerify() {
    const task = view.task
    if (!task.verifies || task.verdictRead) return
    task.verdictRead = true
    const reply = view.events.findLast(e => e.kind === 'artifact' && e.taskId === task.id && !e.passed)
    const target = view.events.find(e => e.kind === 'original' && e.taskId === task.verifies)
    const found = reply ? [...reply.text.matchAll(/^[\s>*#-]*验收\s*[:：]\s*\**\s*(不通过|通过)/gm)].at(-1)?.[1] : null
    const verdict = found === '通过' ? 'passed' : found === '不通过' ? 'failed' : 'unclear'
    const by = reply?.seat ?? task.seat
    commit({ kind:'verified', taskId:null, seat:null, opId:null, ref:task.verifies, verdict, by, about:task.id, ...(reply ? { reply:reply.event_id } : {}),
      text:nameOf(by) + ' 验收 #' + (target?.seq ?? '?') + '：' + verdictWords[verdict] + '。' })
  }
  // With checking on, a task that changed files is handed to another seat as soon as it completes.
  async function autoVerify() {
    const task = view.task
    if (view.verify === 'off' || task.verifies || task.checkAsked || task.plan || !(task.scope === 'single' || !task.scope)) return
    task.checkAsked = true
    if (!view.events.some(e => e.kind === 'artifact' && e.taskId === task.id && e.files?.changed?.length)) return
    try {
      const req = await verifyRequest(task.id)
      commit({ kind:'queued', taskId:null, seat:null, opId:null, front:true, hop:0, request:req, text:'请 ' + nameOf(req.seat) + ' 验收刚完成的改动' })
    } catch (cause) {
      commit({ kind:'notice', taskId:null, seat:null, opId:null, text:'刚完成的改动还没有人验收：' + String(cause?.message ?? cause).slice(0, 200) })
    }
  }

  // A task's own git worktree, on a new airoom/… branch from the main folder's current commit. If the main
  // folder is not a git repository, the task works in the folder itself and the room says so.
  async function isolate(taskId) {
    const folder = roomFolders()[0]
    const short = taskId.replace(/-/g, '').slice(0, 8)
    const now = new Date(), two = n => String(n).padStart(2, '0')
    const branch = 'airoom/' + now.getFullYear() + two(now.getMonth() + 1) + two(now.getDate()) + '-' + short
    const path = join(directory, 'worktrees', short)
    try {
      const made = await addWorktree(folder, path, branch)
      if (closing || fault) return
      commit({ kind:'worktree', taskId:null, seat:null, opId:null, action:'created', task:taskId, path, branch, base:made.base, baseBranch:made.baseBranch, folder,
        text:'这个任务在自己的 worktree 里做：分支 ' + branch + '（从 ' + (made.baseBranch ?? made.base.slice(0, 7)) + ' 开出），位置 ' + path })
    } catch (cause) {
      if (closing || fault) return
      commit({ kind:'notice', taskId:null, seat:null, opId:null, text:'没能为这个任务建 worktree（' + String(cause?.message ?? cause).slice(0, 200) + '），直接在主文件夹里做。' })
    }
  }

  // Asks a chosen small model one thing through the normal seat path (subscription only, model checked).
  async function oneShot(choice, opKey, prompt, signal) {
    const provider = providers[choice.seat]
    const report = await inspected(provider, choice.seat, { model: choice.model, effort: choice.effort }, mode === 'local' ? signal : undefined, false, null, { level: 'text' })
    try {
      if (report.state !== 'ready') return { failure: report.reason || '席位未就绪' }
      const authorize = report.authorize ?? provider.authorize?.bind(provider)
      const permit = mode === 'protocol-fixture' ? { execute: provider.route?.bind(provider) ?? provider.execute.bind(provider) }
        : await authorize?.({ taskId: opKey, opId: opKey, selection: { model: choice.model, effort: choice.effort }, scope: 'single' })
      if (!permit?.execute) return { failure: '席位没有给出发送许可' }
      const result = await permit.execute({ taskId: opKey, opId: opKey, text: prompt, handoffs: [], scope: 'single',
        selection: { model: choice.model, effort: choice.effort }, signal, onText: () => {}, onStopped: () => {} })
      if (!textValue(result?.text)) return { failure: result?.stopped ?? '没有收到正文' }
      if (mode === 'local' && result.model !== choice.model) return { failure: '应答型号 ' + (result.model ?? '未知') + ' 与所选 ' + choice.model + ' 不符' }
      return { text: result.text, route: routeFacts(result.route) }
    } catch { return { failure: '过程中断' } }
    finally { await report.dispose?.() }
  }

  // The room summary: what is older than the recent lines a new session gets, folded into the previous
  // summary by the chosen small model. Run by hand, or on its own after a task when the room is set to.
  function summaryWanted() {
    const pending = allLines(view.summary?.upTo ?? 0)
    return pending.length > view.context.lines ? pending : null
  }
  async function summarize(byHand = false) {
    if (summarizing || closing || fault) return
    const pending = allLines(view.summary?.upTo ?? 0)
    // Keep the newest lines out of the summary: a new session reads them as they were.
    const keep = byHand ? Math.min(6, Math.floor(pending.length / 3)) : Math.floor(view.context.lines / 2)
    let take = pending.slice(0, Math.max(0, pending.length - keep))
    if (!take.length) { if (byHand) commit({ kind:'notice', taskId:null, seat:null, opId:null, text:'还没有需要整理进摘要的记录。' }); return }
    // One pass reads at most about 80 000 characters; the rest waits for the next pass.
    let size = 0
    take = take.filter(line => (size += Math.min(line.text.length, 3000)) <= 80000)
    const lines = take.map(line => ({ seq: line.seq, label: line.author === 'yan' ? 'Yan' : nameOf(line.author), text: line.text.length > 3000 ? line.text.slice(0, 3000) + '…（已截断）' : line.text }))
    const upTo = take.at(-1).seq
    const choice = { ...view.summarizer }
    summaryController = new AbortController()
    summarizing = { seat: choice.seat, model: choice.model, upTo }
    changed()
    let outcome
    try {
      outcome = await oneShot(choice, 'summary/' + upTo, summaryPrompt({ previous: view.summary, lines, names: Object.fromEntries(seats.map(seat => [seat, nameOf(seat)])) }), summaryController.signal)
    } finally { summarizing = null; summaryController = null }
    if (closing || fault) return
    const text = outcome.text ? readSummary(outcome.text) : null
    if (!text) {
      commit({ kind:'notice', taskId:null, seat:null, opId:null, text:'房间摘要没有整理成（' + (outcome.failure ?? '结果无法使用') + '），新会话仍按原样附上最近的记录。' })
      return
    }
    commit({ kind:'summary', taskId:null, seat:null, opId:null, upTo, summary:text, by:choice,
      text:'房间摘要已更新：整理到 #' + upTo + '（' + nameOf(choice.seat) + ' ' + choice.model + '）。新会话会先读这份摘要。' })
  }
  function maybeSummarize() {
    if (!view.context.summary || summarizing || closing || fault || active(view.task) || routing || !summaryWanted()) return
    summarizeWork = summarize(false).catch(() => {}).finally(() => { summarizeWork = null })
  }
  let summarizeWork = null, summaryController = null

  // Scheduled messages: checked every half minute while the room is open.
  async function runSchedules(now = new Date()) {
    if (closing || fault || routing) return
    for (const item of view.schedules) {
      const { lastRun } = scheduleTimes(item)
      if (!isDue(item, { lastRun, created: item.created, now })) continue
      await fire(item).catch(cause => { try { commit({ kind:'notice', taskId:null, seat:null, opId:null, text:'定时任务“' + (item.name || item.text.slice(0, 20)) + '”没有发出：' + String(cause?.message ?? cause).slice(0, 200) }) } catch {} })
    }
  }
  async function fire(item) {
    commit({ kind:'scheduled', taskId:null, seat:null, opId:null, ref:item.id, text:'定时任务' + (item.name ? '“' + item.name + '”' : '') + '：' + item.text.slice(0, 200) })
    await sendAs(item.target, item.text)
  }
  // Words sent on Yan's behalf by a schedule or a trigger: to one seat, to everyone at once, or the way the scene says.
  async function sendAs(target, text) {
    if (isSeat(target)) request({ type:'ask', seat:target, text })
    else if (target === 'chat') {
      const members = seats.filter(seat => view.selections[seat])
      if (!members.length) throw error('还没有选好型号的席位。')
      request({ type:'chat', text, members })
    } else await dispatch({ type:'say', text, revision:revision() })
  }

  // Event triggers. The pull request of the main folder is read every two minutes while a trigger wants it;
  // a trigger fires when what it watches changes to something new. What is already there when the trigger is
  // made is the starting point, not news.
  const nameOfTrigger = item => item.name ? '“' + item.name + '”' : '“' + item.text.slice(0, 20) + '”'
  async function fireTrigger(item, { mark = null, detail = '', body = '' } = {}) {
    commit({ kind:'triggered', taskId:null, seat:null, opId:null, ref:item.id, ...(mark ? { mark } : {}),
      text:'事件触发' + nameOfTrigger(item) + '（' + triggerKinds[item.kind] + '）' + (detail ? '：' + detail.slice(0, 300) : '') })
    await sendAs(item.target, item.text + (detail ? '\n\n（触发原因）' + detail : '') + (body ? '\n\n（事件内容，来自本机脚本）\n' + body : ''))
  }
  const triggerFailed = (item, cause) => { try { commit({ kind:'notice', taskId:null, seat:null, opId:null,
    text:'事件触发' + nameOfTrigger(item) + '没有发出：' + String(cause?.message ?? cause).slice(0, 200) }) } catch {} }
  let lastPoll = 0
  async function runTriggers({ now = Date.now(), force = false } = {}) {
    if (closing || fault || !github?.pullRequest || routing) return
    const wanted = view.triggers.filter(item => item.enabled && isGithub(item.kind))
    if (!wanted.length || (!force && now - lastPoll < 120000)) return
    lastPoll = now
    let pr
    try { pr = await github.pullRequest(roomFolders()[0]) } catch { return }
    if (closing || fault) return
    for (const item of wanted) {
      if (!view.triggers.some(other => other.id === item.id && other.enabled)) continue
      const mark = markOf(item.kind, pr)
      const last = view.events.findLast(e => e.kind === 'triggered' && e.ref === item.id)
      if (!last) {
        commit({ kind:'triggered', taskId:null, seat:null, opId:null, ref:item.id, mark:mark ?? 'none', quiet:true,
          text:'事件触发' + nameOfTrigger(item) + '开始留意' + (pr ? '拉取请求 #' + pr.number : '主文件夹当前分支的拉取请求（现在还没有）') + '。' })
        continue
      }
      if (!mark || mark === last.mark) continue
      await fireTrigger(item, { mark, detail:describeEvent(item.kind, pr) }).catch(cause => triggerFailed(item, cause))
    }
  }
  // A local script calling the room's webhook address. The secret in the address names the trigger.
  const hookTimes = new Map()
  async function hook(secret, body = '') {
    if (closing || fault || typeof secret !== 'string') return null
    const given = Buffer.from(secret)
    const item = view.triggers.find(other => other.kind === 'webhook' && other.enabled && other.secret.length === secret.length && timingSafeEqual(Buffer.from(other.secret), given))
    if (!item) return null
    if (Date.now() - (hookTimes.get(item.id) ?? 0) < 5000) return { ok:false, reason:'这个触发刚刚才触发过，请隔 5 秒再试。' }
    hookTimes.set(item.id, Date.now())
    const text = String(body ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, hookBodyLimit).trim()
    try { await fireTrigger(item, { body:text }); return { ok:true, name:item.name } }
    catch (cause) { triggerFailed(item, cause); return { ok:false, reason:String(cause?.message ?? cause).slice(0, 200) } }
  }
  const clock = setInterval(() => { runSchedules().catch(() => {}).then(() => runTriggers()).catch(() => {}) }, 30000)
  clock.unref?.()

  // The request a past message of Yan's made, to send again (approving a plan, or a rewrite).
  function requestLike(source, text) {
    const extra = { ...(source.attachments?.length ? { attachments: source.attachments } : {}) }
    if (source.scope === 'single') return { type:'ask', seat:source.seat, text, ...extra }
    if (source.scope === 'chat') return { type:'chat', text, members:source.members, ...extra }
    if (source.scope === 'round') return { type:'round', text, members:source.members, ...(source.chat ? { scene:true } : {}), ...extra }
    if (source.scope === 'review') return { type:'review', stage:'answer', text, members:source.members, chair:source.chair, ...extra }
    return { type:'start', text, ...extra }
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
          : 'Yan → ' + (e.scope === 'single' ? '@' + who(e.seat) : e.consensus ? '商议（第 ' + e.consensus.round + ' 轮）' : e.scope === 'round' ? '群聊' : e.scope === 'review' ? '评审（' + reviewStages[e.stage] + '）'
            : '接力（' + (e.order ?? seats).map(who).join(' → ') + '）')
        if (e.fromQueue || e.verifies || (e.scope === 'review' && e.stage !== 'answer')) { out.push('*' + to + (e.verifies ? '：验收另一席完成的工作' : '') + '*（' + when(e.at) + '）', ''); count++; continue }
        head = to; body = e.text
      } else if (e.kind === 'artifact' && !e.passed) {
        head = who(e.seat) + '（' + e.selection.model + ' · ' + e.selection.effort + '）'
        body = e.text + (e.activity?.length ? '\n\n动手记录：\n' + e.activity.map(line => '- ' + line).join('\n') : '')
      } else if (['routed', 'memory', 'blocked', 'interrupted', 'notice', 'undone', 'approval_result', 'steered', 'handover', 'verified', 'triggered', 'scheduled', 'consensus'].includes(e.kind)) {
        out.push(quote(e.text), ''); count++; continue
      } else continue
      out.push('**' + head + '**（' + when(e.at) + (e.via ? '，来自 ' + e.via.device : '') + '）', '', body, '')
      count++
    }
    out.push('## 房间记忆', '', ...(view.memory.length ? view.memory.map(item => '- ' + item.note + '（' + who(item.by) + '）') : ['（没有）']), '')
    return { text: out.join('\n'), count }
  }

  function schedule() {
    if (pending) return
    controller = new AbortController()
    const {signal} = controller
    pending = origin.exit(() => (async () => {
      await new Promise(resolve => setImmediate(resolve))
      for (;;) {
        while (!closing && !fault && !signal.aborted && view.task?.state === 'ready') await step(signal)
        if (closing || fault || signal.aborted) break
        // A finished task may hand work on: seat-to-seat mentions first, then whatever was queued.
        if (view.task?.state === 'completed') { followMentions(); followReview(); followConsensus(); followVerify(); await autoVerify() }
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
      else if (!closing && !fault) maybeSummarize()
    }))
  }
  async function whenIdle() { while (pending || routingWork || summarizeWork) await (pending ?? routingWork ?? summarizeWork) }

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
    const id = randomUUID()
    commit({ kind:'original', opId:null, taskId:id, text:req.text,
      // The first round of a deliberation names the whole deliberation.
      ...(req.type === 'round' && req.consensus ? { consensus:{ root:req.consensus.root ?? id, round:req.consensus.round, max:req.consensus.max } } : {}),
      ...(req.fromConsensus ? { fromConsensus:req.fromConsensus } : {}),
      seat: req.type === 'ask' ? req.seat : req.type === 'round' || req.type === 'chat' ? req.members[0] : review ? (req.stage === 'chair' ? req.chair : req.members[0]) : order[0],
      ...(review ? { scope:'review', stage:req.stage, members:req.members, chair:req.chair,
        ...(req.reviewOf ? { reviewOf:req.reviewOf, labels:req.labels } : {}), ...(req.judgedIn ? { judgedIn:req.judgedIn } : {}) } : {}),
      ...(order ? {order} : {}), ...(fromMessage ? {fromMessage} : {}),
      ...(req.attachments?.length ? {attachments:req.attachments} : {}), ...(req.plan ? {plan:true} : {}),
      ...(req.fromPlan ? {fromPlan:req.fromPlan} : {}), ...(req.revises ? {revises:req.revises} : {}),
      ...(req.verifies ? {verifies:req.verifies} : {}), ...(req.fixes ? {fixes:req.fixes} : {}),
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
    if (req.type === 'round' && !req.scene && !req.consensus) {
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
    if (!view.mentions || task.followed || task.consensus || !['single','round','chat'].includes(task.scope)) return
    task.followed = true
    const replies = view.events.filter(e => e.taskId === task.id && e.kind === 'artifact' && !e.passed)
    // A seat that asks everyone ("@大家 …") opens a deliberation on that line.
    const call = replies.map(reply => ({ reply, line: /^[ \t>*-]*@(?:大家|全体|所有人)[\s:：，,]*(\S.*)$/m.exec(reply.text)?.[1]?.trim() })).find(item => item.line)
    const everyone = seats.filter(seat => view.selections[seat])
    if (call && everyone.length >= 2 && (task.hop ?? 0) + 1 <= mentionLimit) {
      commit({ kind:'queued', taskId:null, seat:null, opId:null, front:true, hop:(task.hop ?? 0) + 1, mentionedBy:{ seat:call.reply.seat, eventId:call.reply.event_id },
        request:{ type:'round', members:everyone, text:nameOf(call.reply.seat) + ' 提出要大家商议：' + call.line.slice(0, 2000), consensus:{ round:1, max:consensusRounds } },
        text:nameOf(call.reply.seat) + ' 请大家商议' })
      return
    }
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
    routingWork = origin.exit(() => decide(message, routingController).finally(() => { routing = null; routingWork = null; routingController = null }))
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
    const carried = { ...(message.attachments?.length ? { attachments:message.attachments } : {}), ...(message.plan ? { plan:true } : {}), ...(message.revises ? { revises:message.revises } : {}) }
    const req = decision.action === 'single' ? { type:'ask', seat:decision.seat, text:message.text, ...carried } : { type:'chat', text:message.text, members:chatMembers, ...carried }
    if (view.task && ['ready','running'].includes(view.task.state)) {
      commit({ kind:'queued', taskId:null, seat:null, opId:null, request:req, hop:0, text:req.text })
      return
    }
    if (active(view.task)) commit({ kind:'abort', text:'已由新的请求取代。' + (view.task.opId ? '原提交远端结果未确认，不会重发。' : '') })
    begin(req, { fromMessage:message.event_id })
  }

  // A command from Yan. context.via names the paired phone it came from, when it did.
  function dispatch(cmd, context) {
    return context?.via ? origin.run({ device: String(context.via.device ?? '手机').slice(0, 30) }, () => dispatchCommand(cmd)) : dispatchCommand(cmd)
  }
  async function dispatchCommand(cmd) {
    if (closing || fault) throw error('房间已停止写入。',503)
    // Reading a model list changes nothing in the ledger, so it does not depend on the revision.
    if (cmd?.type === 'catalog') return catalog(cmd.seat, cmd.refresh === true)
    if (!cmd || !Number.isSafeInteger(cmd.revision) || cmd.revision !== revision()) throw error('房间已更新，请刷新读取最新记录。')
    // Files attached to what Yan sends, and whether Yan wants a plan first.
    const attached = Array.isArray(cmd.attachments) && cmd.attachments.length ? attachments.describe(cmd.attachments, roomFolders()) : []
    const extra = { ...(attached.length ? { attachments: attached } : {}), ...(cmd.plan === true ? { plan: true } : {}) }
    switch (cmd.type) {
      case 'note':
      {
        if (!textValue(cmd.text)) throw error('请输入群聊原文。',400)
        // With seats set to take part on their own, a message opens a discussion round among them.
        // While a task runs, the round waits in line; a stopped task is never closed by a plain message.
        const members = seats.filter(seat => view.auto[seat])
        if (members.length && (!active(view.task) || ['ready','running'].includes(view.task.state))) request({ type:'round', members, text:cmd.text, ...extra })
        else commit({kind:'message',taskId:null,seat:null,opId:null,text:cmd.text,...(attached.length ? {attachments:attached} : {})})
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
          commit({kind:'original',seat:cmd.seat,opId:null,taskId:randomUUID(),text:cmd.text,scope:'single',afterBlockedTask:view.task.id,...extra})
          schedule()
        } else request(single ? { type:'ask', seat:cmd.seat, text:cmd.text, ...extra } : { type:'start', text:cmd.text, ...extra })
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
      case 'workspace':
        return dispatch({ type:'folders', list: cmd.path === '' ? [] : [cmd.path], revision:cmd.revision })
      case 'folders': {
        if (view.task && ['ready','running'].includes(view.task.state)) throw error('有任务在进行，等它结束再改文件夹。')
        const list = checkFolders(cmd.list ?? [])
        if (list.join('\n') !== view.folders.join('\n')) {
          commit({ kind:'folders', taskId:null, seat:null, opId:null, list,
            text: list.length ? '房间的文件夹：' + list.map((path, i) => (i ? '' : '（主）') + path).join('、') : '房间的文件夹：用默认的 ' + defaultWorkspace })
          // Claude's desktop memory follows the folders; say what it brings now.
          if (view.desktopMemory.claude === true) commit({ kind:'notice', taskId:null, seat:'claude', opId:null, text:nameOf('claude') + '的桌面端记忆跟着文件夹换了：' + memoryFound() })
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
        commit({ kind:'message', taskId:null, seat:null, opId:null, text:cmd.text, ...extra, ...(cmd.revises ? { revises:cmd.revises } : {}) })
        routeMessage(view.events.at(-1))
        break
      }
      case 'review': {
        if (!textValue(cmd.text)) throw error('请输入要评审的问题。',400)
        const members = seats.filter(seat => view.selections[seat])
        const chair = view.chair && view.selections[view.chair] ? view.chair : [...view.roles.order].reverse().find(seat => view.selections[seat])
        if (members.length < 2 || !chair) throw error('评审至少要两席选好了型号。',400)
        request({ type:'review', stage:'answer', text:cmd.text, members, chair, ...extra })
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
        if (seat) { request({ type:'ask', seat, text:cmd.text, ...extra }); break }
        const scene = view.scene ?? defaultScene
        const members = scene.members.filter(name => view.selections[name])
        if (scene.mode === 'chat' || scene.mode === 'round') {
          if (!members.length) throw error('这个情景里还没有选好型号的席位。',400)
          request(scene.mode === 'chat' ? { type:'chat', text:cmd.text, members, ...extra } : { type:'round', text:cmd.text, members, scene:true, ...extra })
        } else if (scene.mode === 'relay') request({ type:'start', text:cmd.text, ...extra })
        else if (scene.mode === 'consensus') return dispatch({ type:'consensus', text:cmd.text, revision:cmd.revision, attachments:cmd.attachments })
        else if (scene.mode === 'review') return dispatch({ type:'review', text:cmd.text, revision:cmd.revision, attachments:cmd.attachments, plan:cmd.plan })
        else return dispatch({ type:'route', text:cmd.text, revision:cmd.revision, attachments:cmd.attachments, plan:cmd.plan })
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
        // Files already put back one by one are left as they are.
        const sets = fileSets(source.files).map(set => ({ ...set, changed: set.changed.filter(file => !view.reverted.includes(revertKey(source.event_id, set.workspace, file.path))) }))
          .filter(set => set.changed.length)
        if (!sets.length) throw error('这一轮改过的文件都已经单独撤销了。')
        await stillKept(sets)
        if (!cmd.force) {
          const later = (await Promise.all(sets.map(set => snapshots.edited(set.workspace, set.after, set.changed)))).flat()
          if (later.length) throw error('这些文件在那之后又改过：' + later.slice(0, 10).join('、') + (later.length > 10 ? ' 等 ' + later.length + ' 个' : '') + '。要覆盖这些改动，请选“仍然撤销”。')
        }
        for (const set of sets) await snapshots.restore(set.workspace, set.before, set.changed)
        const count = sets.reduce((sum, set) => sum + set.changed.length, 0)
        commit({ kind:'undone', taskId:null, seat:null, opId:null, ref:source.event_id, files:sets.flatMap(set => set.changed.map(file => ({ ...file, folder:set.workspace }))),
          text:'已撤销 #' + source.seq + ' 的改动（' + count + ' 个文件）。' })
        break
      }
      case 'revert': {
        // One file of one turn, put back as it was before that turn.
        if (view.task && ['ready','running'].includes(view.task.state)) throw error('有任务在进行，等它结束再撤销。')
        const source = view.events.find(e => e.event_id === cmd.ref && e.files?.changed?.length)
        const set = fileSets(source?.files).find(item => item.workspace === cmd.folder)
        const file = set?.changed.find(item => item.path === cmd.path)
        if (!file) throw error('这一轮没有改过这个文件。',404)
        if (view.undone.includes(source.event_id) || view.reverted.includes(revertKey(source.event_id, set.workspace, file.path))) throw error('这个文件已经撤销过了。')
        await stillKept([set])
        if (!cmd.force && (await snapshots.edited(set.workspace, set.after, [file])).length) throw error('这个文件在那之后又改过：' + file.path + '。要覆盖，请选“仍然撤销”。')
        await snapshots.restore(set.workspace, set.before, [file])
        commit({ kind:'reverted', taskId:null, seat:null, opId:null, ref:source.event_id, folder:set.workspace, path:file.path,
          text:'已撤销 #' + source.seq + ' 对 ' + file.path + ' 的' + ({ A:'新建', M:'修改', D:'删除' }[file.status] ?? '改动') + '。' })
        break
      }
      case 'revise': {
        // Yan rewrites their latest message: whatever it started stops, and the new version goes out the same way.
        if (!textValue(cmd.text)) throw error('请输入改写后的内容。',400)
        const source = view.events.find(e => e.event_id === cmd.ref)
        const own = e => (e.kind === 'message' || (e.kind === 'original' && !e.fromQueue && !e.fromMessage && !e.mentionedBy && !e.verifies && !e.fixes && !(e.scope === 'review' && e.stage !== 'answer'))) && e.actor === 'yan'
        if (!source || !own(source) || view.revised.includes(source.event_id)) throw error('只能改写你自己发的消息。',404)
        if (view.events.some(e => e.seq > source.seq && own(e))) throw error('只能改写你最近发的一条。')
        const routed = source.kind === 'message' ? view.events.find(e => e.kind === 'routed' && e.about === source.event_id) : null
        const started = source.kind === 'original' ? source.taskId : routed ? view.events.find(e => e.kind === 'original' && e.fromMessage === source.event_id)?.taskId : null
        if (started && active(view.task) && view.task.id === started) {
          if (['ready','running'].includes(view.task.state)) interrupt('Yan 改写了这条消息，这一轮已停止。已经发出的消息不会重发。')
          commit({ kind:'abort', text:'已由改写后的消息取代。' })
          controller?.abort()
        }
        commit({ kind:'revised', taskId:null, seat:null, opId:null, ref:source.event_id, text:'Yan 改写了 #' + source.seq + '，新的版本照原来的方式发出。' })
        const attachedAgain = attached.length ? attached : source.attachments ?? []
        const carried = { ...(attachedAgain.length ? { attachments:attachedAgain } : {}), ...(source.plan ? { plan:true } : {}), revises:source.event_id }
        if (source.kind === 'original') request({ ...requestLike(source, cmd.text), ...carried })
        else if (routed) {
          if (routing) throw error('上一条消息还在自动分派，请稍候。')
          commit({ kind:'message', taskId:null, seat:null, opId:null, text:cmd.text, ...carried })
          routeMessage(view.events.at(-1))
        } else commit({ kind:'message', taskId:null, seat:null, opId:null, text:cmd.text, ...carried })
        break
      }
      case 'stopseat': {
        const entry = [...lives.values()].find(item => item.taskId === view.task?.id && item.seat === cmd.seat)
        if (!entry) throw error(nameOf(cmd.seat) + ' 现在没有在回复。')
        entry.stop()
        break
      }
      case 'approveplan': {
        const plan = pendingPlan()
        if (!plan || plan.ref !== cmd.ref) throw error('这份计划已经处理过了。',404)
        const source = view.events.find(e => e.event_id === plan.ref)
        const written = view.events.filter(e => e.kind === 'artifact' && e.taskId === source.taskId && !e.passed)
        const note = textValue(cmd.note) ? '\nYan 补充：' + cmd.note.trim() : ''
        const text = 'Yan 批准了计划，现在按计划动手。' + note + '\n\n【原来的请求】\n' + source.text + '\n\n' +
          written.map(e => '【' + nameOf(e.seat) + ' 的计划】\n' + e.text).join('\n\n')
        request({ ...requestLike(source, text), fromPlan:source.event_id })
        break
      }
      case 'dropplan': {
        const plan = pendingPlan()
        if (!plan || plan.ref !== cmd.ref) throw error('这份计划已经处理过了。',404)
        commit({ kind:'plan_dropped', taskId:null, seat:null, opId:null, ref:plan.ref, text:'#' + plan.seq + ' 的计划先放着，不执行。' })
        break
      }
      case 'context': {
        const config = normalizeContext(cmd)
        if (!config || !seats.includes(cmd.seat) || !textValue(cmd.model) || !textValue(cmd.effort)) throw error('请提供有效的上下文设置：新会话附 5 到 200 条、2000 到 200000 字。',400)
        commit({ kind:'context', taskId:null, seat:null, opId:null, ...config, by:{ seat:cmd.seat, model:cmd.model, effort:cmd.effort },
          text:'新会话附最近 ' + config.lines + ' 条、最多 ' + config.chars + ' 字的房间记录；房间摘要' + (config.summary ? '自动整理' : '只在手动时整理') +
            '，用 ' + nameOf(cmd.seat) + ' 的 ' + cmd.model + ' / ' + cmd.effort + '。' })
        break
      }
      case 'summarize':
        if (summarizing) throw error('房间摘要正在整理。')
        summarizeWork = origin.exit(() => summarize(true).catch(() => {}).finally(() => { summarizeWork = null }))
        break
      case 'schedulesave': {
        const item = normalizeSchedule(cmd.schedule)
        if (!item) throw error('定时任务设置不完整：要有内容和时间（每天几点、每隔多少分钟（至少 10）或某个时刻）。',400)
        const existing = view.schedules.find(other => other.id === item.id)
        if (!existing && view.schedules.length >= scheduleLimit) throw error('一个房间最多 ' + scheduleLimit + ' 个定时任务。')
        const saved = { ...item, created: existing?.created ?? new Date().toISOString() }
        const list = existing ? view.schedules.map(other => other.id === item.id ? saved : other) : [...view.schedules, saved]
        commit({ kind:'schedules', taskId:null, seat:null, opId:null, list, text:(existing ? '改了' : '加了') + '定时任务：' + (item.name || item.text.slice(0, 30)) })
        break
      }
      case 'scheduledelete': {
        const item = view.schedules.find(other => other.id === cmd.id)
        if (!item) throw error('找不到这个定时任务。',404)
        commit({ kind:'schedules', taskId:null, seat:null, opId:null, list:view.schedules.filter(other => other.id !== cmd.id), text:'删掉了定时任务：' + (item.name || item.text.slice(0, 30)) })
        break
      }
      case 'schedulerun': {
        const item = view.schedules.find(other => other.id === cmd.id)
        if (!item) throw error('找不到这个定时任务。',404)
        await fire(item)
        break
      }
      case 'isolation':
        if (!['none', 'worktree'].includes(cmd.mode)) throw error('请选择隔离方式。',400)
        if (view.isolation !== cmd.mode) {
          commit({ kind:'isolation', taskId:null, seat:null, opId:null, mode:cmd.mode,
            text:cmd.mode === 'worktree' ? '之后每个要改文件的任务都在主文件夹仓库的一个新 worktree 里做，做完由你决定合并、保留还是丢弃。' : '席位直接在房间的文件夹里改文件。' })
        }
        break
      case 'worktree': {
        const tree = view.worktrees[cmd.task]
        if (!tree || tree.state !== 'created') throw error('这个 worktree 已经处理过了。',404)
        if (active(view.task) && view.task.id === cmd.task) throw error('这个任务还在进行。')
        if (!['merge', 'discard', 'keep'].includes(cmd.action)) throw error('请选择合并、保留还是丢弃。',400)
        if (cmd.action === 'merge' && view.verify === 'strict' && view.verdicts[cmd.task]?.state !== 'passed') {
          throw error('严格验收开着：这个任务的改动还没有被另一席验收通过，不能合并。先在看板上请另一席验收，或把验收改成不强制。')
        }
        if (cmd.action === 'merge') {
          const original = view.events.find(e => e.kind === 'original' && e.taskId === cmd.task)
          await commitWorktree(tree.path, 'AI Room：' + String(original?.text ?? '任务').split('\n')[0].slice(0, 60))
          const { commits } = await worktreeChanges(tree.path, tree.base)
          if (commits) await mergeBranch(tree.folder, tree.branch)
          await removeWorktree(tree.folder, tree.path, tree.branch, { dropBranch: true })
          commit({ kind:'worktree', taskId:null, seat:null, opId:null, task:cmd.task, action:'merged',
            text:commits ? '已把 ' + tree.branch + ' 合并进主文件夹当前的分支，并删掉了这个 worktree 和分支。' : tree.branch + ' 没有任何改动，已删掉。' })
        } else {
          if (cmd.action === 'keep') await commitWorktree(tree.path, 'AI Room：保留的任务改动')
          await removeWorktree(tree.folder, tree.path, tree.branch, { dropBranch: cmd.action === 'discard' })
          commit({ kind:'worktree', taskId:null, seat:null, opId:null, task:cmd.task, action:cmd.action === 'discard' ? 'discarded' : 'kept',
            text:cmd.action === 'discard' ? '已丢弃 ' + tree.branch + ' 的改动（worktree 和分支都删了）。' : '已保留分支 ' + tree.branch + '（改动已提交在这个分支上），worktree 文件夹删了。' })
        }
        break
      }
      case 'preview':
        if (typeof cmd.command !== 'string' || typeof cmd.url !== 'string') throw error('请填写预览命令和地址。',400)
        if (cmd.command.trim() !== view.preview.command || cmd.url.trim() !== view.preview.url) {
          commit({ kind:'preview', taskId:null, seat:null, opId:null, command:cmd.command.trim(), url:cmd.url.trim(), text:'预览：' + (cmd.command.trim() || '（没有命令）') + (cmd.url.trim() ? ' → ' + cmd.url.trim() : '') })
        }
        break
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
      case 'web':
        if (!seats.includes(cmd.seat) || typeof cmd.enabled !== 'boolean') throw error('请提供有效席位和联网设置。',400)
        if (view.web[cmd.seat] !== cmd.enabled) {
          commit({ kind:'web', seat:cmd.seat, taskId:null, opId:null, enabled:cmd.enabled,
            text:cmd.enabled ? '这一席可以用它客户端自带的网页搜索和网页读取查资料（命令仍然不联网）。' : '这一席不联网。' })
          lastChecks.delete(cmd.seat)
        }
        break
      case 'desktopmemory':
        if (!desktopMemorySeats.includes(cmd.seat) || typeof cmd.enabled !== 'boolean') throw error('这一席不能带桌面端记忆。',400)
        if (view.desktopMemory[cmd.seat] !== cmd.enabled) {
          commit({ kind:'desktopmemory', seat:cmd.seat, taskId:null, opId:null, enabled:cmd.enabled,
            text:!cmd.enabled ? nameOf(cmd.seat) + '不带桌面端记忆，从下一条起开新会话。'
              : cmd.seat === 'claude' ? nameOf(cmd.seat) + '带上你在 Claude Code 里为这个房间的文件夹存的记忆（只读，每轮按最新的带），从下一条起开新会话。' + memoryFound()
              : nameOf(cmd.seat) + '带上你在它桌面端的记忆（只读，不生成新记忆），从下一条起开新会话。' })
          lastChecks.delete(cmd.seat)
        }
        break
      case 'autoresume':
        if (typeof cmd.enabled !== 'boolean') throw error('请提供排队续跑设置。',400)
        if (view.autoResume !== cmd.enabled) {
          commit({ kind:'autoresume', taskId:null, seat:null, opId:null, enabled:cmd.enabled,
            text:cmd.enabled ? '房间重开后，排队的请求自动接着开始；停在半路的那一条记为中止，不重发。' : '房间重开后，排队的请求等你点了再开始。' })
        }
        break
      case 'queuefront': {
        const index = view.queue.findIndex(entry => entry.id === cmd.id)
        if (index < 0) throw error('这条请求已不在排队中。')
        if (index > 0) commit({ kind:'requeued', taskId:null, seat:null, opId:null, queueRef:cmd.id, text:'已把这条排队的请求排到最前。' })
        break
      }
      case 'consensus': {
        // Talk it through until every seat agrees with one plan; nothing is done until Yan approves the settled plan.
        if (!textValue(cmd.text)) throw error('请输入要商议的事。',400)
        const scene = view.scene ?? defaultScene
        const pool = scene.mode === 'consensus' ? scene.members : seats
        const members = seats.filter(seat => pool.includes(seat) && view.selections[seat])
        if (members.length < 2) throw error('商议至少要两席选好了型号。',400)
        request({ type:'round', members, text:cmd.text, consensus:{ round:1, max:consensusRounds }, ...(attached.length ? { attachments:attached } : {}) })
        break
      }
      case 'consensusact': {
        const pending = pendingConsensus()
        if (!pending || pending.ref !== cmd.ref) throw error('这次商议已经处理过了。',404)
        const state = deliberation(cmd.ref)
        const note = textValue(cmd.note) ? cmd.note.trim().slice(0, 4000) : ''
        const record = (kind, text, more = {}) => commit({ kind:'consensus', taskId:null, seat:null, opId:null, ref:cmd.ref, state:kind, text, ...more })
        if (cmd.action === 'drop') record('dropped', '这次商议的方案先放着，不执行。')
        else if (cmd.action === 'adopt') {
          if (pending.state !== 'stalled' || !state.plan) throw error('现在没有可以采用的方案。')
          record('adopted', 'Yan 决定采用 ' + nameOf(state.plan.event.seat) + ' 的最新一版方案' + (state.objecting.length ? '（' + state.objecting.map(nameOf).join('、') + ' 还有不同意见）' : '') + '。')
        } else if (cmd.action === 'more') {
          if (state.round >= consensusLimit) throw error('这次商议已经到了 ' + consensusLimit + ' 轮的上限。')
          const members = state.members.filter(seat => view.selections[seat])
          if (members.length < 2) throw error('商议至少要两席选好了型号。',400)
          const max = Math.min(consensusLimit, state.round + 2)
          record('reopened', note ? 'Yan 看过方案后提了意见，继续商议：' + note.slice(0, 300) : '继续商议，最多到第 ' + max + ' 轮。')
          request({ type:'round', members, text:state.first.text.split('\n\n（Yan 看过方案之后的意见')[0] + (note ? '\n\n（Yan 看过方案之后的意见，请一并考虑：' + note + '）' : ''),
            consensus:{ root:cmd.ref, round:state.round + 1, max } })
        } else if (cmd.action === 'execute') {
          if (!['agreed', 'adopted'].includes(pending.state) || !state.plan) throw error('方案还没有定稿。')
          if (cmd.seat !== '' && !view.selections[cmd.seat]) throw error(nameOf(cmd.seat) + ' 还没有选型号。',400)
          record('executed', 'Yan 批准了定稿的方案，交给' + (cmd.seat ? ' ' + nameOf(cmd.seat) + ' ' : '接力') + '执行。', { to:cmd.seat || 'relay' })
          const text = 'Yan 批准了' + (pending.state === 'agreed' ? '各席商议定稿' : '商议后由 Yan 采用') + '的方案，现在按方案动手。' + (note ? '\nYan 补充：' + note : '') +
            '\n\n【原来的请求】\n' + state.first.text + '\n\n【定稿的方案（' + nameOf(state.plan.event.seat) + ' 执笔）】\n' + state.plan.text
          request(cmd.seat ? { type:'ask', seat:cmd.seat, text, fromConsensus:cmd.ref } : { type:'start', text, fromConsensus:cmd.ref })
        } else throw error('不支持的操作。',400)
        break
      }
      case 'suggest': {
        const by = cmd.seat || null
        if (by !== null && !suggestSeats.includes(by)) throw error('只有 Claude 和 Codex 的官方客户端能预测你的下一句。',400)
        if (view.suggest !== by) {
          suggestion = null; awaitingSuggestion = null
          commit({ kind:'suggestmode', taskId:null, seat:null, opId:null, by,
            text:by ? nameOf(by) + ' 每次回复后预测你的下一句，显示在输入框里（按 Tab 采用）。每次多用这一席一小次额度。' : '不预测你的下一句。' })
        }
        break
      }
      case 'verifymode':
        if (!verifyModes.includes(cmd.mode)) throw error('请选择验收方式。',400)
        if (view.verify !== cmd.mode) {
          commit({ kind:'verifymode', taskId:null, seat:null, opId:null, mode:cmd.mode,
            text:{ off:'改动不自动验收；需要时在看板上请另一席验收。', auto:'改了文件的任务完成后，自动请另一席验收。',
              strict:'改了文件的任务完成后，自动请另一席验收；没通过验收的任务 worktree 不能合并。' }[cmd.mode] })
        }
        break
      case 'verify': {
        const req = await verifyRequest(cmd.task, cmd.seat || null)
        request(req)
        break
      }
      case 'fixfrom': {
        // A check that did not pass goes back to the seat that did the work, with the checker's remarks.
        const verdict = view.verdicts[cmd.task]
        const source = view.events.find(e => e.kind === 'original' && e.taskId === cmd.task)
        const remarks = verdict?.reply ? view.events.find(e => e.event_id === verdict.reply) : null
        if (!source || !remarks || verdict.state === 'passed') throw error('这项任务没有未通过的验收意见。',404)
        const replies = view.events.filter(e => e.kind === 'artifact' && e.taskId === cmd.task && !e.passed)
        const author = (replies.findLast(e => e.files?.changed?.length) ?? replies.at(-1))?.seat
        if (!author) throw error('找不到这项任务的作者。',404)
        request({ type:'ask', seat:author, fixes:cmd.task, text:nameOf(verdict.by) + ' 验收你之前完成的工作，没有通过。请按下面的意见修改，改完说明改了什么。\n\n【原来的请求】\n' +
          source.text.slice(0, 6000) + '\n\n【' + nameOf(verdict.by) + ' 的验收意见】\n' + remarks.text.slice(0, 8000) })
        break
      }
      case 'triggersave': {
        const item = normalizeTrigger(cmd.trigger)
        if (!item) throw error('事件触发设置不完整：要有内容和触发方式。',400)
        const existing = view.triggers.find(other => other.id === item.id)
        if (!existing && view.triggers.length >= triggerLimit) throw error('一个房间最多 ' + triggerLimit + ' 个事件触发。')
        // A webhook keeps the address it was given when it was made.
        const saved = existing?.kind === 'webhook' && item.kind === 'webhook' ? { ...item, secret:existing.secret } : item
        const list = existing ? view.triggers.map(other => other.id === item.id ? saved : other) : [...view.triggers, saved]
        commit({ kind:'triggers', taskId:null, seat:null, opId:null, list, text:(existing ? '改了' : '加了') + '事件触发：' + (item.name || item.text.slice(0, 30)) + '（' + triggerKinds[item.kind] + '）' })
        if (isGithub(item.kind)) runTriggers({ force:true }).catch(() => {})
        break
      }
      case 'triggerdelete': {
        const item = view.triggers.find(other => other.id === cmd.id)
        if (!item) throw error('找不到这个事件触发。',404)
        commit({ kind:'triggers', taskId:null, seat:null, opId:null, list:view.triggers.filter(other => other.id !== cmd.id), text:'删掉了事件触发：' + (item.name || item.text.slice(0, 30)) })
        break
      }
      case 'triggerrun': {
        const item = view.triggers.find(other => other.id === cmd.id)
        if (!item) throw error('找不到这个事件触发。',404)
        await fireTrigger(item, { detail:'（你手动试了一次）' })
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
  // With "go on after reopening" set (off unless Yan turns it on), the requests left in line start again by
  // themselves when the room opens. A task that was stopped half-way is closed first: what it had already sent
  // is never sent again, and its result stays unknown on the record.
  if (view.autoResume && view.queue.length) {
    setImmediate(() => {
      try {
        if (closing || fault || !view.queue.length) return
        if (view.task && ['ready', 'running'].includes(view.task.state)) return
        if (active(view.task)) commit({ kind:'abort', text:'房间重开：停在半路的这一条记为中止' + (view.task.opId ? '（已发出的消息不会重发，结果未知）' : '') + '，按设置继续排队的请求。' })
        startNext()
      } catch {}
    })
  }
  return {
    snapshot, dispatch, whenIdle,
    setTitle(name) { title = typeof name === 'string' ? name : null },
    // A consistent copy of this room's ledger at that moment, written to a new file (see backups.mjs).
    backupTo(file) {
      if (closing || fault) throw error('房间已经关闭。', 503)
      db.exec("VACUUM INTO '" + String(file).replace(/'/g, "''") + "'")
    },
    async disconnect() { interrupt(); await whenIdle(); return snapshot() },
    async close() {
      if (closing) return
      closing = true
      clearInterval(clock)
      summaryController?.abort()
      try { interrupt(); await whenIdle() } finally { shut() }
    },
    // For the host: the room's own folder for files it serves, the folders it works in, and a turn's diff.
    directory, attachments, folders: roomFolders, runSchedules, runTriggers, hook, status, events: () => view.events,
    async diff(ref, folder, path) {
      const source = view.events.find(e => e.event_id === ref)
      const set = fileSets(source?.files).find(item => item.workspace === folder)
      if (!set || !set.changed.some(file => file.path === path)) throw error('这一轮没有改过这个文件。', 404)
      await stillKept([set])
      return snapshots.diff(set.workspace, set.before, set.after, path)
    },
  }
}

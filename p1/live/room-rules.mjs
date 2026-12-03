// The room's fixed rules and small helpers: seats, presets, access levels, mentions, memory notes, plans and
// stances, request shapes, receipts. Nothing here touches the ledger or the seats; room.mjs and ledger.mjs use it.

export const seats = ['neon', 'claude', 'codex']
export const bySeat = (value) => Object.fromEntries(seats.map(seat => [seat, value]))
// single: one named seat. round: a discussion among the seats that take part on their own, in seat order.
// Otherwise the three-seat relay.
export const followingSeat = task => task.scope === 'single' || (task.scope === 'review' && task.stage === 'chair') ? undefined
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
export const validOrder = order => Array.isArray(order) && order.length >= 2 && order.length <= 3 && new Set(order).size === order.length && order.every(seat => seats.includes(seat))
export const validParts = parts => parts && seats.every(seat => typeof parts[seat] === 'string' && parts[seat].trim() && parts[seat].length <= 200)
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
export const approvalTimeoutMs = 10 * 60 * 1000
// Codes a seat reports when it stopped before sending because its plan quota is used up.
export const quotaCodes = Object.freeze(['claude_quota_full', 'codex_limit_reached', 'neon_quota_empty'])
// The room's folders an access covers (a task worktree stands in for the main folder but counts as it).
export const foldersOf = access => access?.roomFolders ?? access?.folders ?? (access?.workspace ? [access.workspace] : [])
export const sameAccess = (a, b) => (a?.level ?? 'text') === (b?.level ?? 'text') && foldersOf(a).join('\n') === foldersOf(b).join('\n') && (a?.web === true) === (b?.web === true) &&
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
export const verdictWords = { passed: '通过', failed: '不通过', unclear: '没有给出明确结论' }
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
export const validDeliberation = (value, taskId) => value && typeof value === 'object' && textValue(value.root) && Number.isInteger(value.round) && value.round >= 1 &&
  Number.isInteger(value.max) && value.max >= value.round && value.max <= consensusLimit && (value.round > 1 || value.root === taskId)
export const deliberationStates = ['agreed', 'stalled', 'adopted', 'dropped', 'executed', 'reopened']
// Running totals of what each seat's adopted replies cost in this room, from the receipts in the ledger.
export const noUsage = () => ({ runs: 0, input: 0, output: 0, thinking: 0, cacheRead: 0, fiveHour: 0, weekly: 0, credits: 0 })
export function addUsage(total, seat, route) {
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
export const revertKey = (ref, folder, path) => ref + '\n' + folder + '\n' + path
export const names = { neon: '基米氖', claude: 'Claude', codex: 'Codex' }
// Seat-to-seat hand-offs: a reply line that starts with @name (outside code) asks that seat next.
export const mentionLimit = 3
// Other names a seat answers to (display names chosen by Yan), as { seat: [names] }.
export const aliasPattern = aliases => ['基米氖', 'neon', 'gemini', 'claude', 'codex',
  ...Object.values(aliases ?? {}).flat().filter(name => typeof name === 'string' && name)]
  .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length).join('|')
export const seatOf = (word, aliases) => {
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
export const validNote = note => textValue(note) && note.trim().length <= memoryLimit && !/[\x00-\x1f\x7f]/.test(note)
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
export const reviewStage = name => ['answer', 'judge', 'chair'].includes(name)
export const validReview = request => reviewStage(request.stage) && seats.includes(request.chair) && Array.isArray(request.members) &&
  request.members.length >= 2 && new Set(request.members).size === request.members.length && request.members.every(seat => seats.includes(seat)) &&
  (request.stage === 'answer' || (textValue(request.reviewOf) && request.labels && typeof request.labels === 'object')) &&
  (request.stage !== 'chair' || textValue(request.judgedIn))
export const validRequest = request => request && textValue(request.text) && (
  (request.type === 'ask' && seats.includes(request.seat)) || request.type === 'start' || (request.type === 'review' && validReview(request)) ||
  (request.type === 'chat' && distinctMembers(request.members)) ||
  (request.type === 'round' && validMembers(request.members, request.members?.[0])))
export const distinctMembers = members => Array.isArray(members) && members.length > 0 && new Set(members).size === members.length && members.every(seat => seats.includes(seat))
export const validMembers = (members, first) => Array.isArray(members) && members.length > 0 && members[0] === first &&
  members.every((seat, i) => seats.includes(seat) && (i === 0 || seats.indexOf(members[i - 1]) < seats.indexOf(seat)))
export const active = task => task && !['completed', 'aborted'].includes(task.state)
export const canAskAnotherSeat = (task, seat) => task?.state === 'blocked' && !task.opId && task.seat !== seat
export const textValue = value => typeof value === 'string' && value.trim().length > 0
export const equalChoice = (a, b) => a && b && a.model === b.model && a.effort === b.effort
export const choiceOf = value => ({ model: value.model, effort: value.effort })
export const choiceFields = ['model', 'effort']
export const verifiedSource = source => source === 'session' || source === 'response'
export const sourcesOf = sources => Object.fromEntries(choiceFields.map(key => [
  key, ['response','session','request'].includes(sources?.[key]) ? sources[key] : 'unknown',
]))
export const statedSource = source => source === 'request' || verifiedSource(source)
// Before a send, both fields must at least be stated on the request to the official client.
export const bothStated = sources => choiceFields.every(key => statedSource(sources?.[key]))
// After a send, the provider itself must report the answering model. Effort may stay as requested.
export const modelConfirmed = sources => verifiedSource(sources?.model) && statedSource(sources?.effort)
export const routeFacts = route => {
  if (!route || typeof route !== 'object' || Array.isArray(route)) return null
  const entries = Object.entries(route).filter(([key, value]) => key.length <= 40 &&
    (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= 80)))
  return entries.length && entries.length <= 40 ? Object.fromEntries(entries) : null
}
export const refsEqual = (a,b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v,i) => v === b[i])
// A reply's text is kept once, in the record itself. Records written before 2026-12-03 also carry it a second time
// as an attachment; those must still match exactly.
export const replyCopyValid = event => (event.attachments?.length ?? 0) === 0 ||
  (event.attachments.length === 1 && event.attachments[0]?.id === event.event_id + '/text' && event.attachments[0].text === event.text)

export const error = (message, status = 409) => Object.assign(new Error(message), { status, statusCode: status })
export const blocked = (seat, code, reason) => ({ provider: seat, state: 'blocked', code, reason, facts: {} })

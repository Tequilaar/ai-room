import test from 'node:test'
import assert from 'node:assert/strict'
import { compose } from './prompt.mjs'

test('a single-seat question is sent exactly as written', () => {
  assert.equal(compose({ seat: 'claude', scope: 'single', text: '  原文\n保留  ' }), '  原文\n保留  ')
  assert.equal(compose({ seat: 'claude', text: '原文', handoffs: [] }), '原文')
})

test('unread room lines come first; a new session is also told where it is', () => {
  const context = { lines: [{ author: 'yan', text: '大家好' }, { author: 'yan', to: 'relay', text: '写通知' }, { author: 'neon', text: '要点' }], omitted: 0 }
  const continued = compose({ seat: 'codex', scope: 'single', text: '你怎么看', context, fresh: false })
  assert.match(continued, /^以下是房间里在你上次发言之后的记录/)
  assert.match(continued, /\[Yan\]: 大家好\n\[Yan → 三席接力\]: 写通知\n\[基米氖\]: 要点/)
  assert.match(continued, /现在 Yan 点名你。请回复下面这条：\n\n你怎么看$/)
  const fresh = compose({ seat: 'codex', scope: 'single', text: '你怎么看', context })
  assert.match(fresh, /^你在 AI Room 群聊房间里，成员有 Yan（使用者）、基米氖、Claude、Codex。你是 Codex 席。\n\n以下是房间里最近的记录/)
  assert.equal(compose({ seat: 'codex', scope: 'single', text: '你怎么看', context: { lines: [], omitted: 0 } }), '你怎么看')
  assert.match(compose({ seat: 'neon', scope: 'relay', text: '写通知', context, fresh: false }), /只完成你这一席的部分；职责只是分工参考[\s\S]*（无需接力）[\s\S]*以下是房间里在你上次发言之后的记录[\s\S]*【任务原文】\n写通知$/)
})

test('file access and seat-to-seat mentions are explained; a mention-originated ask says who asked', () => {
  const asked = compose({ seat: 'codex', scope: 'single', text: 'Claude 在房间里点名你：@Codex 核对', askedBy: 'claude', mentions: true,
    access: { level: 'read', workspace: '/w' } })
  assert.match(asked, /你可以读取工作文件夹 \/w 里的文件（只读）/)
  assert.match(asked, /在单独一行的开头写 @基米氖、@Claude 或 @Codex/)
  assert.match(asked, /现在 Claude 点名你。请回复下面这条：\n\nClaude 在房间里点名你：@Codex 核对$/)
  assert.doesNotMatch(compose({ seat: 'neon', scope: 'relay', text: 'x', mentions: true }), /@基米氖、@Claude/)
  assert.match(compose({ seat: 'neon', scope: 'round', text: 'x', access: { level: 'write', workspace: '/w' } }), /读取和修改工作文件夹 \/w[\s\S]*只回复 PASS/)
})

test('a relay follows the room\'s roles: order and each seat\'s part', () => {
  const roles = { order: ['claude', 'codex', 'neon'], parts: { claude: '架构：给出方案', codex: '实现：写代码', neon: '审查：找问题' } }
  const text = compose({ seat: 'codex', scope: 'relay', text: '做个工具', roles })
  assert.match(text, /^这是 AI Room 里的一次接力：Claude（架构） → Codex（实现） → 基米氖（审查）。\n\n你是其中的 Codex 席，负责实现：写代码。/)
})

test('in a relay each seat is told its own part and receives the earlier work under the original text', () => {
  const first = compose({ seat: 'neon', scope: 'relay', text: '写通知', handoffs: [] })
  assert.match(first, /你是其中的 基米氖 席，负责整理需求/)
  assert.match(first, /【任务原文】\n写通知$/)
  const last = compose({ seat: 'codex', scope: 'relay', text: '写通知',
    handoffs: [{ seat: 'neon', text: '要点' }, { seat: 'claude', text: '通知稿' }] })
  assert.match(last, /你是其中的 Codex 席，负责验收/)
  assert.ok(last.indexOf('【任务原文】\n写通知') < last.indexOf('【基米氖 的产物】\n要点'))
  assert.ok(last.indexOf('【基米氖 的产物】\n要点') < last.indexOf('【Claude 的产物】\n通知稿'))
})

test('room memory: a new session gets every note and the way to add one; a continued session only the new notes', () => {
  const notes = [{ note: '接口统一用 JSON', by: 'yan' }, { note: '测试放进测试记录房间', by: 'codex' }]
  const fresh = compose({ seat: 'claude', scope: 'single', text: '问题', memory: { notes, fresh: true } })
  assert.match(fresh, /房间记忆（长期有效的决定和规则）：\n- 接口统一用 JSON（Yan）\n- 测试放进测试记录房间（Codex）/)
  assert.match(fresh, /单独一行写“记住：”/)
  const later = compose({ seat: 'claude', scope: 'single', text: '问题', fresh: false, memory: { notes: notes.slice(1), fresh: false } })
  assert.match(later, /房间记忆里新加了：\n- 测试放进测试记录房间（Codex）/)
  assert.doesNotMatch(later, /单独一行写“记住：”/)
  assert.equal(compose({ seat: 'claude', scope: 'single', text: '问题', fresh: false, memory: { notes: [], fresh: false } }), '问题')
})

test('review prompts: answer alone; judge anonymous answers with a ranking line; the chair sees answers and reviews', () => {
  const answers = [{ seat: 'neon', label: '方案 A', part: 'answer', text: '甲' }, { seat: 'codex', label: '方案 B', part: 'answer', text: '乙' }]
  const first = compose({ seat: 'claude', scope: 'review', text: '哪个好？', review: { stage: 'answer' } })
  assert.match(first, /各自独立回答[\s\S]*【问题】\n哪个好？$/)
  const judge = compose({ seat: 'claude', scope: 'review', text: '哪个好？', handoffs: answers, review: { stage: 'judge' } })
  assert.match(judge, /排名：B > A > C[\s\S]*【方案 A】\n甲\n\n【方案 B】\n乙/)
  assert.doesNotMatch(judge.split('以下是各方案')[1], /基米氖|Codex|Claude/)
  const chair = compose({ seat: 'codex', scope: 'review', text: '哪个好？', review: { stage: 'chair' },
    handoffs: [...answers, { seat: 'claude', label: '评审 1', part: 'review', text: 'A 更好' }] })
  assert.match(chair, /你是主席[\s\S]*【方案 B】\n乙[\s\S]*以下是各份评审：\n\n【评审 1】\nA 更好/)
})

test('chat prompts: everyone answers at once without seeing the others; a persona comes first in a new session; display names are used', () => {
  const chat = compose({ seat: 'codex', scope: 'chat', text: '你们好', names: { codex: '白龙' }, persona: '说话简洁。' })
  assert.match(chat, /^你在这个房间里的人设：\n说话简洁。\n\n你在 AI Room 群聊房间里，成员有 Yan（使用者）、基米氖、Claude、白龙。你是 白龙 席。/)
  assert.match(chat, /Yan 在群里说：\n你们好[\s\S]*其他席位也在同时回答/)
  assert.doesNotMatch(compose({ seat: 'codex', scope: 'chat', text: '你们好', fresh: false, persona: '说话简洁。' }), /人设/)
  const later = compose({ seat: 'claude', scope: 'relay', text: '写通知', roles: { order: ['neon', 'claude'], parts: { neon: '整理：x', claude: '执行：y' } } })
  assert.match(later, /没有要补充的，只回复 PASS/)
  assert.doesNotMatch(later, /无需接力/)
})

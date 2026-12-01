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
  assert.match(compose({ seat: 'neon', scope: 'relay', text: '写通知', context, fresh: false }), /只完成你这一席的部分。\n\n以下是房间里在你上次发言之后的记录[\s\S]*【任务原文】\n写通知$/)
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

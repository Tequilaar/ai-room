import test from 'node:test'
import assert from 'node:assert/strict'
import { parseInline, parseMarkdown } from './markdown.js'

const text = nodes => nodes.map(n => n.type === 'text' ? n.text : n.type === 'br' ? '\n' : n.children ? `<${n.type}>` + text(n.children) + `</${n.type}>` : `<code>${n.text}</code>`).join('')

test('headings, lists, rules and paragraphs from a real seat reply', () => {
  const blocks = parseMarkdown('### 【基米氖席 · 需求整理清单】\n\n**1. 任务目标**\n- 为一次**虚构的周末读书会**撰写一段活动通知文案。\n- 第二条\n\n---\n结尾')
  assert.deepEqual(blocks.map(b => b.type), ['heading', 'paragraph', 'list', 'hr', 'paragraph'])
  assert.equal(blocks[0].level, 3)
  assert.equal(text(blocks[1].inline), '<strong>1. 任务目标</strong>')
  assert.equal(blocks[2].items.length, 2)
  assert.equal(text(blocks[2].items[0][0].inline), '为一次<strong>虚构的周末读书会</strong>撰写一段活动通知文案。')
})

test('a table with alignment, and cells that contain inline marks', () => {
  const [intro, table] = parseMarkdown('**验收结论：通过。**\n\n| 核对项 | 验收结果 |\n|---|:--:|\n| 字数 | 共 69 个字符，`≤80` |\n| 时间 | 本周六 |')
  assert.equal(intro.type, 'paragraph')
  assert.equal(table.type, 'table')
  assert.deepEqual(table.align, ['', 'center'])
  assert.deepEqual(table.head.map(text), ['核对项', '验收结果'])
  assert.deepEqual(table.rows.map(row => row.map(text)), [['字数', '共 69 个字符，<code>≤80</code>'], ['时间', '本周六']])
})

test('nested and ordered lists, quotes, and fenced code kept verbatim', () => {
  const [list, quote, code] = parseMarkdown('1. 第一\n   - 子项 *斜体*\n2. 第二\n\n> 引用 **重点**\n> 第二行\n\n```js\nconst a = "<b>"\n```')
  assert.equal(list.ordered, true)
  assert.deepEqual(list.items[0].map(b => b.type), ['paragraph', 'list'])
  assert.equal(text(list.items[0][1].items[0][0].inline), '子项 <em>斜体</em>')
  assert.equal(quote.type, 'quote')
  assert.equal(text(quote.children[0].inline), '引用 <strong>重点</strong>\n第二行')
  assert.deepEqual([code.type, code.lang, code.text], ['code', 'js', 'const a = "<b>"'])
})

test('HTML stays text and only http(s) links become links', () => {
  const nodes = parseInline('<img src=x onerror=alert(1)> [好](https://example.com/a) [坏](javascript:alert(1)) 见 https://example.com/b。')
  assert.equal(nodes[0].type, 'text')
  assert.ok(nodes[0].text.startsWith('<img src=x'))
  const links = nodes.filter(n => n.type === 'link').map(n => n.href)
  assert.deepEqual(links, ['https://example.com/a', 'https://example.com/b'])
  assert.ok(text(nodes).includes('[坏](javascript:alert(1))'))
})

test('plain text with single line breaks and underscores inside words is left alone', () => {
  const [p] = parseMarkdown('房间已连通\nsnake_case_name 不是斜体')
  assert.equal(text(p.inline), '房间已连通\nsnake_case_name 不是斜体')
})

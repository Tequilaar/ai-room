// Reading Yan's Claude Code memory for the room's folders. Everything happens in a temporary home; synthetic text only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memoryCharLimit, memoryFolderOf, memoryPrompt, memorySummary, readDesktopMemory } from './memory.mjs'

function home(t) {
  const root = mkdtempSync(join(tmpdir(), 'airoom-claude-memory-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
const slug = path => path.replace(/[^a-zA-Z0-9]/g, '-')
function memoryAt(root, folder, files) {
  const dir = join(root, '.claude', 'projects', slug(folder), 'memory')
  mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  return dir
}

test('a folder\'s memory is found by Claude Code\'s own naming, also for non-Latin paths and by the repository\'s top folder', t => {
  const root = home(t)
  const projects = join(root, '.claude', 'projects')
  const plain = join(root, 'Projects', 'AI Room')
  const dir = memoryAt(root, plain, { 'MEMORY.md': '- [a](a.md)' })
  assert.equal(memoryFolderOf(plain, projects), dir)
  assert.ok(dir.includes('-Projects-AI-Room'))
  const chinese = join(root, '学生阶段（ab 4.Semester）', 'SMS')
  const second = memoryAt(root, chinese, { 'MEMORY.md': 'x' })
  assert.equal(memoryFolderOf(chinese, projects), second)
  // A folder inside a git repository: Claude Code keeps the memory under the repository's top folder.
  const repo = join(root, 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  mkdirSync(join(repo, 'src', 'deep'), { recursive: true })
  const top = memoryAt(root, repo, { 'MEMORY.md': 'repo' })
  assert.equal(memoryFolderOf(join(repo, 'src', 'deep'), projects), top)
  assert.equal(memoryFolderOf(join(root, 'nowhere'), projects), null)
  // Past 200 characters Claude Code adds a hash; the folder is found by its first 200 when only one matches.
  const long = join(root, 'x'.repeat(230))
  const name = slug(long).slice(0, 200) + '-abc123'
  mkdirSync(join(projects, name, 'memory'), { recursive: true })
  assert.equal(memoryFolderOf(long, projects), join(projects, name, 'memory'))
})

test('the memory is read in order, links are not followed, the user-wide CLAUDE.md comes first, and the text is capped', t => {
  const root = home(t)
  const folder = join(root, 'Projects', 'AI Room')
  const dir = memoryAt(root, folder, { 'b-topic.md': '主题 B', 'MEMORY.md': '- [B](b-topic.md)', 'a-topic.md': '主题 A', 'notes.txt': '不读' })
  writeFileSync(join(root, 'secret.md'), '不该被读到')
  symlinkSync(join(root, 'secret.md'), join(dir, 'z-link.md'))
  writeFileSync(join(root, '.claude', 'CLAUDE.md'), '全局：用中文')
  const memory = readDesktopMemory([folder, folder, join(root, 'empty')], { home: root })
  assert.deepEqual(memory.sources.map(item => [item.name, item.files]), [['全局说明', 1], ['AI Room', 3]])
  assert.ok(memory.text.indexOf('全局：用中文') < memory.text.indexOf('### MEMORY.md'))
  assert.ok(memory.text.indexOf('### MEMORY.md') < memory.text.indexOf('### a-topic.md'))
  assert.ok(memory.text.indexOf('### a-topic.md') < memory.text.indexOf('### b-topic.md'))
  assert.ok(!memory.text.includes('不该被读到') && !memory.text.includes('不读'))
  assert.equal(memory.cut, false)
  assert.match(memoryPrompt(memory), /只读地带进来[\s\S]*主题 B/)
  assert.match(memorySummary(memory, [folder]), /^找到：全局说明（1 个文件，\d+ 字）、AI Room（3 个文件，\d+ 字）。$/)
  const big = readDesktopMemory([folder], { home: root, limit: 20 })
  assert.equal(big.cut, true)
  assert.match(big.text, /后面的没有带上/)
  assert.match(memorySummary(big, [folder]), new RegExp('只带前 ' + memoryCharLimit + ' 字'))
})

test('with nothing to bring the prompt is empty and the record says why', t => {
  const root = home(t)
  const none = readDesktopMemory([], { home: root })
  assert.deepEqual([none.sources, none.text, memoryPrompt(none)], [[], '', ''])
  assert.match(memorySummary(none, []), /还没附文件夹/)
  assert.match(memorySummary(readDesktopMemory([join(root, 'p')], { home: root }), [join(root, 'p')]), /还没有记忆/)
})

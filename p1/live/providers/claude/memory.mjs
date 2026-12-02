// Yan's Claude Code memory for the room's folders, read only, for the Claude seat whose desktop-memory switch is
// on. Claude Code keeps the memory of a project in ~/.claude/projects/<the folder's path with every character
// that is not a letter or digit turned into "-">/memory/ (by the repository's top folder when the folder is inside
// a git repository): an index, MEMORY.md, and the files it lists. Paths longer than 200 such characters get a
// hash on the end; those are found by their first 200 characters when that is unambiguous. The user-wide
// ~/.claude/CLAUDE.md, when there is one, is brought too. Nothing is written, copied or sent anywhere else: the
// text goes to the seat's own CLI process as part of its system prompt.
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const memoryCharLimit = 40000
const fileLimit = 200000
const slug = path => String(path).replace(/[^a-zA-Z0-9]/g, '-')
const isDirectory = path => { try { return lstatSync(path).isDirectory() } catch { return false } }
const isFile = path => { try { const stat = lstatSync(path); return stat.isFile() && stat.size <= fileLimit } catch { return false } }
const entries = path => { try { return readdirSync(path) } catch { return [] } }

function gitTop(folder) {
  let at = folder
  for (let step = 0; step < 64; step++) {
    try { lstatSync(join(at, '.git')); return at } catch {}
    const up = dirname(at)
    if (up === at) return null
    at = up
  }
  return null
}

// The memory folder Claude Code uses for this folder, or null when it has none.
export function memoryFolderOf(folder, projects = join(homedir(), '.claude', 'projects')) {
  for (const base of [...new Set([folder, gitTop(folder)].filter(Boolean))]) {
    const name = slug(base)
    let found = null
    if (name.length <= 200) found = join(projects, name, 'memory')
    else {
      const matches = entries(projects).filter(entry => entry.startsWith(name.slice(0, 200) + '-'))
      if (matches.length === 1) found = join(projects, matches[0], 'memory')
    }
    if (found && isDirectory(found)) return found
  }
  return null
}

// The files of one memory folder: MEMORY.md first, then the other Markdown files by name. Links are not followed.
function memoryFiles(folder) {
  const names = entries(folder).filter(name => name.endsWith('.md') && isFile(join(folder, name)))
  return [...names.filter(name => name === 'MEMORY.md'), ...names.filter(name => name !== 'MEMORY.md').sort()]
}

// What there is to bring for these folders: one source per folder that has memory, plus the user-wide CLAUDE.md.
// The text is cut at the limit; `cut` says so.
export function readDesktopMemory(folders = [], { home = homedir(), limit = memoryCharLimit } = {}) {
  const projects = join(home, '.claude', 'projects')
  const sources = []
  const parts = []
  const user = join(home, '.claude', 'CLAUDE.md')
  if (isFile(user)) {
    const text = readFileSync(user, 'utf8').trim()
    if (text) { sources.push({ name: '全局说明', folder: null, files: 1, chars: text.length }); parts.push('## 你在 Claude Code 里的全局说明（~/.claude/CLAUDE.md）\n\n' + text) }
  }
  const seen = new Set()
  for (const folder of folders) {
    const memory = typeof folder === 'string' ? memoryFolderOf(folder, projects) : null
    if (!memory || seen.has(memory)) continue
    seen.add(memory)
    const files = memoryFiles(memory)
    const bodies = files.map(name => ({ name, text: readFileSync(join(memory, name), 'utf8').trim() })).filter(item => item.text)
    if (!bodies.length) continue
    const chars = bodies.reduce((sum, item) => sum + item.text.length, 0)
    sources.push({ name: folder.split('/').filter(Boolean).at(-1) ?? folder, folder, files: bodies.length, chars })
    parts.push('## 项目 ' + folder + ' 的记忆（' + bodies.length + ' 个文件）\n\n' + bodies.map(item => '### ' + item.name + '\n\n' + item.text).join('\n\n'))
  }
  let text = parts.join('\n\n')
  const cut = text.length > limit
  if (cut) text = text.slice(0, limit) + '\n\n（记忆太长，后面的没有带上。）'
  return { sources, text, chars: text.length, cut }
}

// The words for the seat's system prompt, or '' when there is nothing to bring.
export function memoryPrompt(memory) {
  if (!memory?.text) return ''
  return '\n\n以下是 Yan 在 Claude Code（桌面端）里存的记忆，由 AI Room 只读地带进来，用得上时可以参考。不要修改这些记忆文件；' +
    '群聊里另外两席也会看到你的回复，没有必要时不要复述其中的私人细节。\n\n' + memory.text
}

// One line saying what was found, for the room's record.
export function memorySummary(memory, folders = []) {
  if (memory?.sources?.length) {
    return '找到：' + memory.sources.map(item => item.name + '（' + item.files + ' 个文件，' + item.chars + ' 字）').join('、') + (memory.cut ? '；太长，只带前 ' + memoryCharLimit + ' 字' : '') + '。'
  }
  return folders.length ? '房间附的文件夹在 Claude Code 里还没有记忆，暂时没有可带的。' : '这个房间还没附文件夹（Claude Code 的记忆按项目文件夹存），暂时没有可带的。'
}

// The local folders a room works in. A room may have several; the first is the main one (commands and git
// run there). Seats with file access may only touch these folders. The page can browse and preview them,
// and find files by name for @-references. Every path from the page is resolved inside one of the folders,
// following symbolic links, before anything is read.
import { chmodSync, closeSync, existsSync, openSync, readSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'

const error = (message, status = 400) => Object.assign(new Error(message), { status, statusCode: status })
export const folderLimit = 8
// Folders that are never listed in the tree or searched for @-references.
const skipped = new Set(['.git', 'node_modules', '.DS_Store', '.next', '.nuxt', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.cache', '.turbo', 'DerivedData', 'Pods'])
export const imageTypes = Object.freeze({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' })
export const previewLimit = 1024 * 1024
// Folders directly in the home folder that may never be a room's folder (see checkFolder).
export const privateFolders = Object.freeze(['.ssh', '.gnupg', '.aws', '.azure', '.config', '.docker', '.kube', '.password-store', '.local',
  '.codex', '.claude', '.gemini', '.agents', '.cursor', '.vscode', '.npm', '.Trash'])

// A folder Yan names: inside the home folder, not the home folder itself and not ~/Library.
export function checkFolder(path) {
  if (typeof path !== 'string' || !path.trim()) throw error('请提供文件夹路径。')
  let real
  try { real = realpathSync(resolve(path.trim().replace(/^~(?=$|\/)/, homedir()))) } catch { throw error('找不到这个文件夹：' + path.trim()) }
  if (!statSync(real).isDirectory()) throw error('这不是一个文件夹：' + real)
  const home = realpathSync(homedir())
  if (!real.startsWith(home + sep) || real.startsWith(join(home, 'Library') + sep) || real === join(home, 'Library')) {
    throw error('工作文件夹必须在你的用户目录里（不能是用户目录本身或“资源库”）：' + real)
  }
  // These hold sign-ins, keys and the official clients' own records; a seat with file access must never be
  // pointed at them, nor at anything inside them.
  const top = real.slice(home.length + 1).split(sep)[0]
  if (privateFolders.includes(top)) throw error('这个文件夹存放登录信息、密钥或各家客户端自己的记录，不能附给房间：' + join(home, top))
  return real
}

// A list of folders: each checked, no repeats, none inside another.
export function checkFolders(list) {
  if (!Array.isArray(list) || list.length > folderLimit) throw error('一个房间最多附 ' + folderLimit + ' 个文件夹。')
  const real = list.map(checkFolder)
  for (const [i, a] of real.entries()) for (const [j, b] of real.entries()) {
    if (i !== j && (a === b || a.startsWith(b + sep))) throw error(a === b ? '同一个文件夹附了两次：' + a : a + ' 在 ' + b + ' 里面，只附外层的那个就够了。')
  }
  return real
}

// True when a path stays inside the folder (after normalising "..").
export function inside(path, folder) {
  if (typeof path !== 'string' || !isAbsolute(path) || typeof folder !== 'string') return false
  const target = normalize(path), base = normalize(folder).replace(/\/+$/, '')
  return target === base || target.startsWith(base + '/')
}
export const insideAny = (path, folders) => (folders ?? []).some(folder => inside(path, folder))

// A path relative to one of the folders, resolved and checked (symbolic links may not lead outside).
export function within(folder, rel = '') {
  if (typeof rel !== 'string' || rel.length > 2048 || rel.includes('\0')) throw error('路径无效。')
  const full = normalize(join(folder, rel))
  if (!inside(full, folder)) throw error('路径不在这个文件夹里。')
  let real
  try { real = realpathSync(full) } catch { throw error('找不到：' + rel, 404) }
  const root = realpathSync(folder)
  if (real !== root && !real.startsWith(root + sep)) throw error('这个路径通向文件夹以外。')
  return real
}

// One level of a folder, folders first.
export function listFolder(folder, rel = '') {
  const path = within(folder, rel)
  if (!statSync(path).isDirectory()) throw error('这不是一个文件夹。')
  const entries = []
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.name === '.DS_Store' || entry.name === '.git') continue
    const dir = entry.isDirectory() || (entry.isSymbolicLink() && (() => { try { return statSync(join(path, entry.name)).isDirectory() } catch { return false } })())
    let size = null
    if (!dir) { try { size = statSync(join(path, entry.name)).size } catch {} }
    entries.push({ name: entry.name, dir, size, heavy: dir && skipped.has(entry.name) })
    if (entries.length >= 1000) break
  }
  entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name))
  return { path: relative(folder, path), entries }
}

const looksBinary = bytes => bytes.includes(0)
function head(path, size) {
  const fd = openSync(path, 'r')
  try { const buffer = Buffer.alloc(size); const read = readSync(fd, buffer, 0, size, 0); return buffer.subarray(0, read) } finally { closeSync(fd) }
}

// What the page shows for a file: text (up to 1 MB), or that it is an image or other binary.
export function previewFile(folder, rel) {
  const path = within(folder, rel)
  const stat = statSync(path)
  if (!stat.isFile()) throw error('这不是一个文件。')
  const type = imageTypes[extname(path).toLowerCase()]
  if (type) return { kind: 'image', type, size: stat.size }
  const bytes = head(path, Math.min(stat.size, previewLimit))
  if (looksBinary(bytes.subarray(0, 8192))) return { kind: 'binary', size: stat.size }
  return { kind: 'text', size: stat.size, text: bytes.toString('utf8'), truncated: stat.size > previewLimit, stamp: stampOf(stat) }
}

// Yan editing a text file from the page. Only text, up to the preview limit, inside one of the room's folders
// and never under .git. What Yan started from is compared with what is on disk now, so a change made meanwhile
// (by a seat, or in another program) is not overwritten without Yan saying so.
const stampOf = stat => Math.round(stat.mtimeMs) + ':' + stat.size
export function saveFile(folder, rel, text, { stamp = null, create = false, force = false } = {}) {
  if (typeof text !== 'string' || text.includes('\0')) throw error('只能保存文本。')
  if (Buffer.byteLength(text) > previewLimit) throw error('文件太大：页面里只能保存 1 MB 以内的文本。', 413)
  if (typeof rel !== 'string' || !rel.trim() || rel.split('/').some(part => part === '.git' || part === '..')) throw error('路径无效。')
  if (create) {
    const name = basename(rel)
    if (!name || name.length > 255 || /[\x00-\x1f\x7f]/.test(name)) throw error('文件名无效。')
    const parent = within(folder, dirname(rel) === '.' ? '' : dirname(rel))
    if (!statSync(parent).isDirectory()) throw error('上一级不是文件夹。')
    const target = join(parent, name)
    if (existsSync(target)) throw error('已经有同名的文件了。', 409)
    writeFileSync(target, text, { flag: 'wx', mode: 0o644 })
    return { path: relative(realpathSync(folder), target), stamp: stampOf(statSync(target)), size: Buffer.byteLength(text) }
  }
  const path = within(folder, rel)
  const stat = statSync(path)
  if (!stat.isFile()) throw error('这不是一个文件。')
  if (imageTypes[extname(path).toLowerCase()] || looksBinary(head(path, Math.min(stat.size, 8192)))) throw error('这不是文本文件，不能在页面里改。')
  if (stat.size > previewLimit) throw error('文件超过 1 MB，页面里只显示了开头，不能在这里保存。', 413)
  if (!force && stamp !== stampOf(stat)) throw error('这个文件在你打开之后又被改过。重新打开看看，或者选“仍然保存”覆盖它。', 409)
  const temporary = path + '.airoom-' + process.pid + '.tmp'
  writeFileSync(temporary, text, { mode: stat.mode & 0o777 })
  try { chmodSync(temporary, stat.mode & 0o777); renameSync(temporary, path) }
  catch (cause) { try { writeFileSync(path, text) } finally { try { renameSync(temporary, temporary + '.failed') } catch {} } }
  return { path: rel, stamp: stampOf(statSync(path)), size: Buffer.byteLength(text) }
}

// Text of a file for a seat (an @-reference): up to `limit` bytes, or null for a binary file.
export function fileText(path, limit = 200 * 1024) {
  const stat = statSync(path)
  const bytes = head(path, Math.min(stat.size, limit))
  if (looksBinary(bytes.subarray(0, 8192))) return null
  return { text: bytes.toString('utf8'), truncated: stat.size > limit, size: stat.size }
}

// Files whose name or path contains the query, for @-references. Walks each folder breadth first,
// skipping heavy folders; the walk is cached briefly.
const walks = new Map()
function walk(folder) {
  const cached = walks.get(folder)
  if (cached && Date.now() - cached.at < 30000) return cached.files
  const files = []
  const queue = ['']
  let seen = 0
  while (queue.length && seen < 40000) {
    const rel = queue.shift()
    let entries
    try { entries = readdirSync(join(folder, rel), { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      seen++
      if (skipped.has(entry.name) || entry.name.startsWith('.') && entry.name !== '.github') continue
      const path = rel ? rel + '/' + entry.name : entry.name
      if (entry.isDirectory()) queue.push(path)
      else if (entry.isFile()) files.push(path)
    }
  }
  walks.set(folder, { at: Date.now(), files })
  return files
}
export function findFiles(folders, query, limit = 30) {
  const q = String(query ?? '').trim().toLowerCase()
  const found = []
  for (const folder of folders) {
    for (const path of walk(folder)) {
      const lower = path.toLowerCase()
      if (q && !lower.includes(q)) continue
      const name = basename(lower)
      found.push({ folder, path, score: !q ? 2 : name.startsWith(q) ? 0 : name.includes(q) ? 1 : 2 })
    }
  }
  found.sort((a, b) => a.score - b.score || a.path.length - b.path.length)
  return found.slice(0, limit).map(({ folder, path }) => ({ folder, path }))
}

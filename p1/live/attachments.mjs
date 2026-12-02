// Files Yan attaches to a message: uploaded ones (pasted screenshots, dropped files) are kept in the room's
// own attachments folder; @-referenced ones stay where they are in the room's folders. A seat receives
// images as images, PDFs as documents where its client takes them, and text files as text; anything else
// by name and path only.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { fileText, imageTypes, within } from './folders.mjs'

const error = (message, status = 400) => Object.assign(new Error(message), { status, statusCode: status })
export const uploadLimit = 20 * 1024 * 1024
export const attachLimit = 10
const types = { ...imageTypes, '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv' }
export const typeOf = name => types[extname(name).toLowerCase()] ?? 'application/octet-stream'
const cleanName = name => {
  const base = basename(String(name ?? '')).replace(/[\x00-\x1f\x7f/\\:]/g, '').replace(/^\.+/, '').trim().slice(0, 120)
  return base || 'file'
}
export const validAttachment = item => item && typeof item === 'object' && (
  (typeof item.id === 'string' && /^att-[0-9a-f]{12}$/.test(item.id)) ||
  (typeof item.folder === 'string' && item.folder.startsWith('/') && item.folder.length <= 1024 && typeof item.path === 'string' && item.path.length > 0 && item.path.length <= 2048))

export function createAttachments(directory) {
  const root = join(directory, 'attachments')
  function save(name, bytes) {
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw error('附件是空的。')
    if (bytes.length > uploadLimit) throw error('附件不能超过 20 MB。', 413)
    const id = 'att-' + randomBytes(6).toString('hex')
    const file = cleanName(name)
    mkdirSync(join(root, id), { recursive: true, mode: 0o700 })
    writeFileSync(join(root, id, file), bytes, { mode: 0o600 })
    return { id, name: file, type: typeOf(file), size: bytes.length }
  }
  function find(id) {
    if (typeof id !== 'string' || !/^att-[0-9a-f]{12}$/.test(id)) return null
    const dir = join(root, id)
    if (!existsSync(dir)) return null
    const name = readdirSync(dir)[0]
    if (!name) return null
    const path = join(dir, name)
    return { id, name, type: typeOf(name), size: statSync(path).size, path }
  }
  // What the ledger keeps for a message: names and where they are, never the bytes.
  function describe(list, folders) {
    if (!Array.isArray(list) || list.length > attachLimit) throw error('一条消息最多附 ' + attachLimit + ' 个文件。')
    return list.map(item => {
      if (!validAttachment(item)) throw error('附件无效。')
      if (item.id) {
        const found = find(item.id)
        if (!found) throw error('附件已不在了，请重新添加。', 404)
        return { id: found.id, name: found.name, type: found.type, size: found.size }
      }
      if (!folders.includes(item.folder)) throw error('引用的文件不在这个房间的文件夹里。')
      const path = within(item.folder, item.path)
      const stat = statSync(path)
      if (!stat.isFile()) throw error('只能引用文件：' + item.path)
      return { folder: item.folder, path: item.path, name: basename(item.path), type: typeOf(item.path), size: stat.size }
    })
  }
  // What a seat receives for each attachment of a message.
  function forSeat(list) {
    const out = []
    for (const item of list ?? []) {
      let path
      try { path = item.id ? find(item.id)?.path : within(item.folder, item.path) } catch { path = null }
      if (!path) { out.push({ name: item.name, missing: true }); continue }
      const type = typeOf(path)
      const entry = { name: item.name, type, size: item.size, path, ...(item.folder ? { ref: item.path } : {}) }
      if (imageTypes[extname(path).toLowerCase()] && item.size <= 5 * 1024 * 1024) entry.image = { type, data: readFileSync(path).toString('base64') }
      else if (type === 'application/pdf' && item.size <= 10 * 1024 * 1024) entry.pdf = { data: readFileSync(path).toString('base64') }
      else {
        const text = fileText(path)
        if (text) Object.assign(entry, { text: text.text, truncated: text.truncated })
      }
      out.push(entry)
    }
    return out
  }
  return { save, find, describe, forSeat, root }
}

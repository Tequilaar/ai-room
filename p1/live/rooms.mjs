// Several rooms. Each keeps its own ledger and working folder under the state directory; the list and the room
// to show next are kept in rooms.json beside them. The first room is the ledger that already sits directly in
// the state directory. Every room is open while the app runs: the one Yan is looking at, and the others in the
// background, so a task goes on when Yan switches away and each room's schedules, triggers and queue keep working.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defaultRoles, defaultRouter } from './room.mjs'

const error = (message, status = 409) => Object.assign(new Error(message), { status, statusCode: status })
const validName = name => typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 40 && !/[\x00-\x1f\x7f]/.test(name)

function readRegistry(directory) {
  const file = join(directory, 'rooms.json')
  if (existsSync(file)) {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(data?.rooms) && data.rooms.length && data.rooms.every(room => typeof room?.id === 'string' && typeof room.dir === 'string' &&
        validName(room.name)) && data.rooms.some(room => room.id === data.current)) return data
    throw error('房间列表文件无法识别：' + file, 503)
  }
  return { current: 'first', rooms: [{ id: 'first', name: '第一个房间', dir: '.', createdAt: new Date().toISOString() }] }
}

function writeRegistry(directory, data) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, 'rooms.json')
  writeFileSync(file + '.tmp', JSON.stringify(data, null, 1) + '\n', { mode: 0o600 })
  renameSync(file + '.tmp', file)
}

// Settings a new room starts with, copied from the room it was created in. The working folder is not copied.
async function inherit(from, to) {
  const state = await from.snapshot()
  const act = async cmd => to.dispatch({ ...cmd, revision: (await to.snapshot()).revision })
  for (const seat of ['neon', 'claude', 'codex']) {
    const choice = state.selections?.[seat]
    if (choice) await act({ type: 'select', seat, model: choice.model, effort: choice.effort })
    if (state.credits?.[seat]) await act({ type: 'credits', seat, allow: true })
    if (state.auto?.[seat]) await act({ type: 'auto', seat, enabled: true })
    if (state.access?.[seat] && state.access[seat] !== 'text') await act({ type: 'access', seat, level: state.access[seat] })
  }
  if (state.mentions) await act({ type: 'mentions', enabled: true })
  if (state.fallback) await act({ type: 'fallback', enabled: true })
  if (state.chair) await act({ type: 'chair', seat: state.chair })
  if (state.scene && state.scene.id !== 'chat') await act({ type: 'scene', scene: state.scene })
  const seats = ['neon', 'claude', 'codex']
  const changedRoles = state.roles && (state.roles.preset !== defaultRoles.preset || state.roles.order.join() !== defaultRoles.order.join() ||
    seats.some(seat => state.roles.parts[seat] !== defaultRoles.parts[seat]))
  const changedRouter = state.router && ['seat', 'model', 'effort'].some(key => state.router[key] !== defaultRouter[key])
  if (changedRoles) await act({ type: 'roles', preset: state.roles.preset, order: state.roles.order, parts: state.roles.parts })
  if (changedRouter) await act({ type: 'router', seat: state.router.seat, model: state.router.model, effort: state.router.effort })
}

export async function openRoomSet({ directory, open, background = true }) {
  const registry = readRegistry(directory)
  const dirOf = entry => resolve(directory, entry.dir)
  const opened = new Map()
  const opening = new Map()
  let closed = false
  // One open per room, however many callers ask at once.
  function ensure(entry) {
    if (opened.has(entry.id)) return Promise.resolve(opened.get(entry.id))
    if (!opening.has(entry.id)) {
      opening.set(entry.id, (async () => {
        const room = await open(dirOf(entry), entry)
        room.setTitle?.(entry.name)
        if (closed) { await room.close(); throw error('房间已经关闭。', 503) }
        opened.set(entry.id, room)
        return room
      })().finally(() => opening.delete(entry.id)))
    }
    return opening.get(entry.id)
  }
  let current = registry.rooms.find(room => room.id === registry.current)
  let room = await ensure(current)
  writeRegistry(directory, registry)
  let changing = false
  // The rest open one after another once the first is up. A room that cannot be opened (a damaged ledger, or
  // one another process holds) is left closed and says so when Yan switches to it.
  const others = background ? (async () => {
    for (const entry of [...registry.rooms]) {
      if (closed) return
      if (entry.id !== current.id) await ensure(entry).catch(() => {})
    }
  })() : Promise.resolve()

  async function change(work) {
    if (changing) throw error('正在切换房间，请稍候。')
    changing = true
    try { return await work() } finally { changing = false }
  }
  const statusOf = entry => {
    const there = opened.get(entry.id)
    try { return there ? { open: true, ...there.status() } : { open: false } } catch { return { open: false } }
  }
  const list = () => ({ current: current.id, list: registry.rooms.map(entry => ({ id: entry.id, name: entry.name, createdAt: entry.createdAt, status: statusOf(entry) })) })

  return {
    current: () => room,
    list,
    opened: () => [...opened.values()],
    whenAllOpen: () => others,
    async snapshot(options) { return { ...(await room.snapshot(options)), roomId: current.id, rooms: list() } },
    // A room that is open here, by id (the phone looks at rooms on its own).
    roomOf: id => opened.get(id) ?? null,
    async snapshotOf(id, options) {
      const there = opened.get(id)
      return there ? { ...(await there.snapshot(options)), roomId: id, rooms: list() } : { ...(await room.snapshot()), roomId: current.id, rooms: list() }
    },
    async create(name) {
      if (!validName(name)) throw error('房间名称需要 1 到 40 个字。', 400)
      return change(async () => {
        const id = 'r-' + randomBytes(5).toString('hex')
        const entry = { id, name: name.trim(), dir: join('rooms', id), createdAt: new Date().toISOString() }
        const next = await ensure(entry)
        try { await inherit(room, next) } catch (cause) { opened.delete(entry.id); await next.close(); throw cause }
        room = next
        current = entry
        registry.rooms.push(entry)
        registry.current = id
        writeRegistry(directory, registry)
      })
    },
    // The room Yan left keeps running: its task goes on, and its queue, schedules and triggers with it.
    async switchTo(id) {
      const entry = registry.rooms.find(item => item.id === id)
      if (!entry) throw error('找不到这个房间。', 404)
      if (entry.id === current.id) return
      return change(async () => {
        room = await ensure(entry)
        current = entry
        registry.current = id
        writeRegistry(directory, registry)
      })
    },
    // A local script calling a webhook trigger: the secret in the address belongs to one trigger of one room.
    async hook(secret, body) {
      for (const there of opened.values()) {
        const answer = await there.hook?.(secret, body)
        if (answer) return answer
      }
      return null
    },
    // What Yan said and the seats replied, in every room, matching the words (case-insensitive). A room that is
    // not open here is read from its ledger without taking its lock.
    async search(query) {
      const q = String(query ?? '').trim().toLowerCase()
      if (!q || q.length > 200) return []
      const found = []
      const wanted = e => ['message', 'original', 'artifact'].includes(e.kind) && !e.fromQueue && !e.verifies && typeof e.text === 'string' && e.text.toLowerCase().includes(q)
      const hit = (entry, e) => {
        const at = e.text.toLowerCase().indexOf(q)
        found.push({ roomId: entry.id, room: entry.name, seq: e.seq, kind: e.kind, actor: e.actor ?? e.seat ?? null, at: e.at ?? null,
          snippet: (at > 40 ? '…' : '') + e.text.slice(Math.max(0, at - 40), at + q.length + 80).replace(/\s+/g, ' ') })
      }
      for (const entry of registry.rooms) {
        if (found.length >= 100) break
        const there = opened.get(entry.id)
        if (there?.events) { for (const e of there.events()) { if (wanted(e)) hit(entry, e); if (found.length >= 100) break } continue }
        const file = join(dirOf(entry), 'room.sqlite')
        if (!existsSync(file)) continue
        let db
        try {
          db = new DatabaseSync(file, { readOnly: true })
          for (const row of db.prepare('SELECT body FROM events ORDER BY seq').iterate()) {
            const e = JSON.parse(row.body)
            if (wanted(e)) hit(entry, e)
            if (found.length >= 100) break
          }
        } catch { /* An unreadable ledger is skipped. */ }
        finally { try { db?.close() } catch {} }
      }
      return found.slice(0, 100)
    },
    async close() {
      closed = true
      await others.catch(() => {})
      await Promise.allSettled([...opening.values()])
      await Promise.allSettled([...opened.values()].map(there => there.close()))
    },
  }
}

// Copies of every room's ledger, kept apart from the rooms themselves, so a deleted or damaged state folder
// can be put back. Once a day while AI Room runs, each open room writes a consistent copy of its ledger
// (SQLite's VACUUM INTO) into ~/Library/Application Support/AI Room/backups/<date>/, beside a copy of the room
// list and the shared names and scenes. The last fourteen days are kept. Attachments, snapshots and the seats'
// own folders are not copied: the ledger is what cannot be made again.
//
// This stays on this Mac. A copy somewhere else (another disk, iCloud Drive, a git remote) is Yan's choice:
// point AIROOM_BACKUP_TO at a folder and each day's copy goes there too.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const backupEveryMs = 24 * 60 * 60 * 1000
export const keepDays = 14
const day = date => date.toISOString().slice(0, 10)

export function createBackups({ stateDirectory, target, rooms, also = process.env.AIROOM_BACKUP_TO || null, now = () => new Date(), log = () => {} }) {
  let timer = null, running = false
  // The newest day folder, and when it was finished.
  const latest = () => {
    const days = existsSync(target) ? readdirSync(target).filter(name => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort() : []
    if (!days.length) return null
    try { return { name: days.at(-1), at: Date.parse(readFileSync(join(target, days.at(-1), 'done'), 'utf8').trim()) || 0 } } catch { return { name: days.at(-1), at: 0 } }
  }
  async function run({ force = false } = {}) {
    if (running) return null
    const last = latest()
    if (!force && last && now().getTime() - last.at < backupEveryMs) return null
    running = true
    const name = day(now())
    const folder = join(target, name)
    const work = folder + '.partial'
    try {
      rmSync(work, { recursive: true, force: true })
      mkdirSync(work, { recursive: true, mode: 0o700 })
      let count = 0
      for (const { id, room } of rooms()) {
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) continue
        try { room.backupTo(join(work, id + '.sqlite')); count++ } catch (cause) { log('backup-room-failed', id + ' ' + (cause?.message ?? cause)) }
      }
      for (const file of ['rooms.json', 'profile.json']) { try { copyFileSync(join(stateDirectory, file), join(work, file)) } catch {} }
      // Marks the day as complete (its time is when the copy was finished).
      writeFileSync(join(work, 'done'), now().toISOString() + '\n')
      rmSync(folder, { recursive: true, force: true })
      renameSync(work, folder)
      // The old ones go once today's is complete.
      const days = readdirSync(target).filter(entry => /^\d{4}-\d{2}-\d{2}$/.test(entry)).sort()
      for (const old of days.slice(0, Math.max(0, days.length - keepDays))) rmSync(join(target, old), { recursive: true, force: true })
      if (also) {
        try {
          const outside = resolve(also, name)
          rmSync(outside, { recursive: true, force: true })
          mkdirSync(outside, { recursive: true, mode: 0o700 })
          for (const file of readdirSync(folder)) copyFileSync(join(folder, file), join(outside, file))
        } catch (cause) { log('backup-copy-failed', also + ' ' + (cause?.message ?? cause)) }
      }
      log('backup', name + ' · ' + count + ' 个房间')
      return { folder, rooms: count }
    } catch (cause) {
      log('backup-failed', cause)
      rmSync(work, { recursive: true, force: true })
      return null
    } finally { running = false }
  }
  return {
    run,
    start(firstAfterMs = 60000) {
      const tick = () => { run().catch(() => {}) }
      const first = setTimeout(tick, firstAfterMs)
      first.unref?.()
      timer = setInterval(tick, 60 * 60 * 1000)
      timer.unref?.()
      return () => { clearTimeout(first); clearInterval(timer) }
    },
    stop() { clearInterval(timer); timer = null },
  }
}

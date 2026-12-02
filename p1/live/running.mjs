// One room process at a time may hold a state folder's ledgers. While it runs it leaves its address here
// (readable only by this user), so a second entry (the app, the .command or the terminal) can open the
// room that is already running instead of failing.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const fileIn = directory => join(directory, 'running.json')
export function announce(directory, entry, pid = process.pid) {
  const file = fileIn(directory)
  writeFileSync(file + '.tmp', JSON.stringify({ pid, entry, startedAt: new Date().toISOString() }) + '\n', { mode: 0o600 })
  renameSync(file + '.tmp', file)
  return () => { try { if (JSON.parse(readFileSync(file, 'utf8')).pid === pid) rmSync(file, { force: true }) } catch {} }
}
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }
// The running room's address, if the process that wrote it is still alive and the address is local.
export function runningRoom(directory) {
  try {
    const data = JSON.parse(readFileSync(fileIn(directory), 'utf8'))
    const url = new URL(data.entry)
    if (!Number.isSafeInteger(data.pid) || data.pid === process.pid || !alive(data.pid)) return null
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.hash.startsWith('#room=')) return null
    return { pid: data.pid, entry: data.entry }
  } catch { return null }
}
export const isAlive = alive

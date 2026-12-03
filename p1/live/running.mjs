// One room process at a time may hold a state folder's ledgers. While it runs it leaves its address here
// (readable only by this user), so a second entry (the app, the .command or the terminal) can open the
// room that is already running instead of failing.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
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

// Which processes hold the rooms' ledgers open (each room keeps room.lock beside its ledger), and what they are,
// so a room that cannot be opened can say who has it. Read with the system's lsof and ps; [] when unknown.
export function lockHolders(directory, { lsof = '/usr/sbin/lsof', ps = '/bin/ps' } = {}) {
  const locks = [join(directory, 'room.lock'), ...(() => { try { return readdirSync(join(directory, 'rooms')).map(id => join(directory, 'rooms', id, 'room.lock')) } catch { return [] } })()]
    .filter(file => existsSync(file))
  if (!locks.length) return []
  let pids = []
  try { pids = execFileSync(lsof, ['-t', ...locks], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }) }
  catch (cause) { pids = String(cause?.stdout ?? '') }
  const found = [...new Set(String(pids).split('\n').map(Number).filter(pid => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid))]
  return found.map(pid => {
    let command = ''
    try { command = execFileSync(ps, ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch {}
    return { pid, command: command.slice(0, 200) }
  })
}
// One sentence naming them, for the person who could not open the room.
export function describeHolders(holders) {
  if (!holders.length) return '无法打开房间：账本正被别的程序占用，但没查到是哪一个。可以在“活动监视器”里找 node 进程。'
  return '无法打开房间：账本正被' + holders.map(item => '进程 ' + item.pid + (item.command ? '（' + item.command + '）' : '')).join('、') +
    '占用。关掉它（' + (holders.length > 1 ? '它们' : '它') + '是另一个 AI Room 窗口、终端里的 AI Room 或测试脚本时，正常退出即可）再打开。'
}

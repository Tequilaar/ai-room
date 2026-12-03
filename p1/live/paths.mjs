// Where AI Room keeps what it writes. Everything lives under ~/Library/Application Support/AI Room/, outside any
// project folder: the ledgers and seat folders in state/, the files other local apps read (activity.json,
// runs.jsonl) beside it, and the service's own log in logs/. A room may never be given a folder under ~/Library,
// so no seat with file access can be pointed at any of this.
//
// Until 2026-12-02 the state folder sat beside the code (p1/live/state/). moveLegacyState() moves it once, by
// renaming the folder: nothing in it is read or copied.
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isAlive } from './running.mjs'

export const supportDirectory = join(homedir(), 'Library', 'Application Support', 'AI Room')
// AIROOM_STATE points a run at another folder (tests, trying things out).
export const stateDirectory = process.env.AIROOM_STATE ? resolve(process.env.AIROOM_STATE) : join(supportDirectory, 'state')
export const seatDirectory = seat => join(stateDirectory, 'seats', seat)
export const logFile = join(supportDirectory, 'logs', 'service.log')
const codeDirectory = dirname(fileURLToPath(import.meta.url))

// When this code is the copy inside the built app, build.sh has left a note beside it saying which project
// folder it was copied from and at which commit.
export function buildInfo(directory = codeDirectory) {
  try {
    const info = JSON.parse(readFileSync(join(directory, 'build-info.json'), 'utf8'))
    return { source: typeof info.source === 'string' ? info.source : null, commit: typeof info.commit === 'string' ? info.commit : null,
      builtAt: typeof info.builtAt === 'string' ? info.builtAt : null }
  } catch { return null }
}

// The old places of the state folder: beside this code, and beside the project the app was built from.
export function legacyStateDirectories(directory = codeDirectory) {
  return [...new Set([join(directory, 'state'), buildInfo(directory)?.source ? join(buildInfo(directory).source, 'state') : null].filter(Boolean))]
}

// Moves the state folder to its new place when it is still in an old one. Returns what happened:
// { moved: from } after a move, { kept: true } when there was nothing to do, { conflict: from } when both exist
// (the new one is used and the old one is left alone), { failed: from, reason } when the move was not possible
// (another volume, for one: the folder is then left where it is and the caller must not start).
export function moveLegacyState({ target = stateDirectory, sources = legacyStateDirectories(), overridden = Boolean(process.env.AIROOM_STATE) } = {}) {
  if (overridden) return { kept: true }
  const holdsRooms = source => existsSync(join(source, 'rooms.json')) || existsSync(join(source, 'room.sqlite'))
  const old = sources.filter(source => resolve(source) !== resolve(target) && holdsRooms(source))
  if (!old.length) return { kept: true }
  if (existsSync(target)) return { conflict: old[0] }
  // A room still open there (an AI Room started from the old code) must be closed first: its files would move away under it.
  try {
    const running = JSON.parse(readFileSync(join(old[0], 'running.json'), 'utf8'))
    if (Number.isSafeInteger(running.pid) && running.pid !== process.pid && isAlive(running.pid)) return { failed: old[0], reason: '旧位置的房间还开着（进程 ' + running.pid + '），先关掉它' }
  } catch {}
  try {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    renameSync(old[0], target)
    return { moved: old[0] }
  } catch (cause) {
    return { failed: old[0], reason: cause?.code === 'EXDEV' ? '新旧位置不在同一个磁盘上' : String(cause?.code ?? cause?.message ?? cause) }
  }
}

// Scheduled messages: Yan's own words, sent into the room at set times while AI Room is running and the room
// is open (every room is, in the background, while the app runs). Each run is recorded in the room like anything
// Yan sends. A run missed because AI Room was closed is not made up later, except a one-off whose time passed
// less than 12 hours ago, unless the schedule says to catch up: then the latest missed run goes out once when
// AI Room is next open, up to a week late.
const seats = ['neon', 'claude', 'codex']
const plain = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max
export const scheduleLimit = 20
export const targets = Object.freeze({ scene: '按当前情景', chat: '大家同时回', neon: '仅基米氖', claude: '仅 Claude', codex: '仅 Codex' })

export function normalizeSchedule(item) {
  if (!item || typeof item !== 'object') return null
  const { id, name = '', text, target = 'scene', kind, time, days = [], minutes, at, enabled = true, catchUp = false } = item
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(id) || !plain(text, 4000) || !Object.hasOwn(targets, target) || typeof enabled !== 'boolean') return null
  if (typeof name !== 'string' || name.length > 40 || typeof catchUp !== 'boolean') return null
  const base = { id, name: name.trim(), text: text.trim(), target, enabled, ...(catchUp ? { catchUp: true } : {}) }
  if (kind === 'daily') {
    if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null
    if (!Array.isArray(days) || days.some(day => !Number.isInteger(day) || day < 0 || day > 6) || new Set(days).size !== days.length) return null
    return { ...base, kind, time, days: [...days].sort() }
  }
  if (kind === 'interval') {
    if (!Number.isInteger(minutes) || minutes < 10 || minutes > 7 * 24 * 60) return null
    return { ...base, kind, minutes }
  }
  if (kind === 'once') {
    if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return null
    return { ...base, kind, at: new Date(at).toISOString() }
  }
  return null
}

// The moment a schedule should have run most recently, at or before `now` (local time), or null.
export function lastSlot(schedule, now = new Date(), since = null) {
  if (schedule.kind === 'once') return Date.parse(schedule.at) <= now.getTime() ? new Date(schedule.at) : null
  if (schedule.kind === 'interval') {
    const start = since ? new Date(since).getTime() : null
    if (start === null) return null
    const step = schedule.minutes * 60000
    const passed = Math.floor((now.getTime() - start) / step)
    return passed >= 1 ? new Date(start + passed * step) : null
  }
  const [hour, minute] = schedule.time.split(':').map(Number)
  for (let back = 0; back < 8; back++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, hour, minute)
    if (day > now) continue
    if (!schedule.days.length || schedule.days.includes(day.getDay())) return day
  }
  return null
}

// Due now: the latest slot is after the last run, and recent enough (daily and interval: 30 minutes;
// one-off: 12 hours; a week for a schedule that catches up).
export function isDue(schedule, { lastRun = null, created = null, now = new Date() } = {}) {
  if (!schedule.enabled) return false
  const slot = lastSlot(schedule, now, lastRun ?? created)
  if (!slot) return false
  if (lastRun && Date.parse(lastRun) >= slot.getTime()) return false
  const window = schedule.catchUp ? 7 * 24 * 3600000 : schedule.kind === 'once' ? 12 * 3600000 : 30 * 60000
  return now.getTime() - slot.getTime() <= window
}

// When it will run next, for the page.
export function nextRun(schedule, { lastRun = null, created = null, now = new Date() } = {}) {
  if (!schedule.enabled) return null
  if (schedule.kind === 'once') return lastRun ? null : schedule.at
  if (schedule.kind === 'interval') return new Date(Date.parse(lastRun ?? created ?? now.toISOString()) + schedule.minutes * 60000).toISOString()
  const [hour, minute] = schedule.time.split(':').map(Number)
  for (let ahead = 0; ahead < 8; ahead++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead, hour, minute)
    if (day <= now) continue
    if (!schedule.days.length || schedule.days.includes(day.getDay())) return day.toISOString()
  }
  return null
}
export const isSeat = target => seats.includes(target)

// A small, readable mirror of what each seat is doing, for other local apps such as Pacer Plus.
// It holds no message text: seat, model and effort, state, session ids, where each official client keeps
// that session's own record, and the latest quota reading. Finished runs are also appended to runs.jsonl
// beside it (see runs.mjs). The ledger itself (room.sqlite) can be read while the room is open, but its
// layout is the room's own and may change; this file and runs.jsonl are the ones meant for other programs.
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const schema = 'airoom-activity/1'
const seats = ['neon', 'claude', 'codex']
export const clients = { neon: 'antigravity-agy', claude: 'claude-code-cli', codex: 'codex-app-server' }
export const seatFolders = Object.fromEntries(seats.map(seat => [seat, fileURLToPath(new URL('./state/seats/' + seat, import.meta.url))]))
export const defaultActivityFile = join(homedir(), 'Library', 'Application Support', 'AI Room', 'activity.json')

// Where the official client wrote this session. Claude names its project folder after the working
// directory; Codex files rollouts by date; the Neon seat runs agy with its own HOME inside the seat folder.
export function runFileFor(seat, sessionId, { home = homedir(), folders = seatFolders, startedAt } = {}) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{6,128}$/.test(sessionId)) return null
  if (seat === 'claude') return join(home, '.claude', 'projects', folders.claude.replace(/\/+$/, '').replace(/[^A-Za-z0-9]/g, '-'), sessionId + '.jsonl')
  if (seat === 'neon') return join(folders.neon, 'home', '.gemini', 'antigravity-cli', 'conversations', sessionId + '.db')
  if (seat === 'codex') {
    const day = startedAt ? new Date(startedAt) : new Date()
    for (const delta of [0, -1, 1]) {
      const date = new Date(day.getTime() + delta * 86400000)
      const folder = join(home, '.codex', 'sessions', String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'))
      try {
        const found = readdirSync(folder).find(name => name.endsWith('-' + sessionId + '.jsonl'))
        if (found) return join(folder, found)
      } catch { /* No sessions that day. */ }
    }
    return null
  }
  return null
}

const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null
function usageOf(route) {
  const tokens = route && ['tokensInput', 'tokensOutput', 'tokensThinking', 'tokensCacheRead'].some(key => number(route[key]) !== null)
    ? { input: number(route.tokensInput), output: number(route.tokensOutput), thinking: number(route.tokensThinking), cacheRead: number(route.tokensCacheRead) } : null
  const quotaUsed = route && [route.quotaUsedFiveHour, route.quotaUsedWeekly].some(value => number(value) !== null)
    ? { fiveHour: number(route.quotaUsedFiveHour), weekly: number(route.quotaUsedWeekly) } : null
  // Receipts from before the numbers were recorded carry only the sentence (in tokens / quotaUsed).
  const text = value => typeof value === 'string' ? value : null
  return { tokens, tokensText: text(route?.tokensText) ?? text(route?.tokens), quotaUsed, quotaUsedText: text(route?.quotaUsedText) ?? text(route?.quotaUsed) }
}

const ended = { receipt: 'done', blocked: 'blocked', interrupted: 'interrupted', skipped: 'skipped' }

export function activityFrom(state, { now = new Date(), stateDirectory = null, home, folders } = {}) {
  const here = state.rooms?.list?.find(room => room.id === state.rooms.current)
  const running = state.task && ['ready', 'running'].includes(state.task.state)
  const report = {}
  for (const seat of seats) {
    const mine = state.events.filter(event => event.seat === seat && (event.kind === 'dispatch' || ended[event.kind]))
    const dispatch = mine.findLast(event => event.kind === 'dispatch')
    const last = mine.at(-1)
    const receipt = dispatch && state.events.findLast(event => event.kind === 'receipt' && event.opId === dispatch.opId)
    const sessionId = receipt?.nativeSessionId ?? dispatch?.nativeSessionId ?? null
    const live = state.lives?.find(entry => entry.seat === seat) ?? (state.live?.seat === seat ? state.live : null)
    const replying = Boolean(live) || (running && state.task.seat === seat && last?.kind === 'dispatch')
    report[seat] = {
      client: clients[seat],
      model: state.selections?.[seat]?.model ?? null,
      effort: state.selections?.[seat]?.effort ?? null,
      state: replying ? 'replying' : last ? (ended[last.kind] ?? 'unknown') : 'idle',
      access: state.access?.[seat] ?? 'text',
      web: state.web?.[seat] === true,
      // While the seat is replying: when this reply started and how much text has arrived so far (a count, not the text).
      live: replying ? { opId: live?.opId ?? dispatch?.opId ?? null, startedAt: dispatch?.at ?? null, chars: typeof live?.text === 'string' ? live.text.length : 0 } : null,
      lastRun: dispatch ? {
        opId: dispatch.opId, taskId: dispatch.taskId, startedAt: dispatch.at ?? null,
        finishedAt: receipt?.at ?? null,
        model: receipt?.selection?.model ?? dispatch.selection?.model ?? null,
        effort: receipt?.selection?.effort ?? dispatch.selection?.effort ?? null,
        sessionId, runFile: runFileFor(seat, sessionId, { home, folders, startedAt: dispatch.at }),
        // What the reply cost, as the seat reported it (Neon: agy's token counts and the plan windows used, in
        // percentage points). Numbers for programs; the *Text fields are the same as one sentence for people.
        ...usageOf(receipt?.route),
        creditsUsed: number(receipt?.route?.creditsUsed),
        // How full the seat's session was after this reply (tokens), and the model's window when the client reports it.
        contextUsed: number(receipt?.route?.contextUsed), contextWindow: number(receipt?.route?.contextWindow),
      } : null,
      quota: state.quotas?.[seat]?.quota ?? null,
      quotaAt: state.quotas?.[seat]?.at ?? null,
    }
  }
  return {
    schema, app: 'AI Room', updatedAt: now.toISOString(), stateDirectory,
    room: { id: state.roomId ?? null, name: here?.name ?? null },
    task: state.task ? { id: state.task.id, state: state.task.state, scope: state.task.scope ?? 'relay', seat: state.task.seat ?? null } : null,
    routing: state.routing ? { seat: state.routing.seat, model: state.router?.model ?? null, effort: state.router?.effort ?? null } : null,
    // For a notification when something ends: the last task that finished, stopped or was cancelled.
    finished: (() => {
      const end = state.events.findLast(event => ['complete', 'abort', 'interrupted'].includes(event.kind) && event.taskId)
      return end ? { taskId: end.taskId, state: { complete: 'completed', abort: 'aborted', interrupted: 'interrupted' }[end.kind], at: end.at ?? null } : null
    })(),
    // What is waiting for Yan: approvals, a plan to approve, task worktrees to merge or drop.
    waiting: { approvals: state.approvals?.length ?? 0, plan: Boolean(state.pendingPlan), worktrees: state.pendingWorktrees?.length ?? 0,
      checks: state.board?.tasks?.filter(task => ['verify', 'failed'].includes(task.state)).length ?? 0 },
    // Every room, including the ones running in the background: whether a task runs there and what waits for Yan.
    rooms: (state.rooms?.list ?? []).map(room => ({ id: room.id, name: room.name, current: room.id === state.rooms.current,
      open: room.status?.open === true, busy: room.status?.busy === true, task: room.status?.task ?? null, queue: room.status?.queue ?? 0,
      waiting: { approvals: room.status?.approvals ?? 0, plan: room.status?.plan === true, worktrees: room.status?.worktrees ?? 0 } })),
    seats: report,
  }
}

// Writes are atomic (temporary file, then rename) and one at a time; the newest state wins.
export function createActivityWriter(file, options = {}) {
  let running = false, again = null
  async function write(read) {
    if (running) { again = read; return }
    running = true
    try {
      for (let next = read; next; next = again, again = null) {
        const state = await next()
        const text = JSON.stringify(activityFrom(state, options), null, 1) + '\n'
        if (!existsSync(dirname(file))) mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
        writeFileSync(file + '.tmp', text, { mode: 0o600 })
        renameSync(file + '.tmp', file)
      }
    } catch { /* The mirror is best effort; the ledger stays the record. */ } finally { running = false }
  }
  return { write }
}

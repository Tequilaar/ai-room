// One line per finished run, for other local programs such as Pacer Plus: which seat ran, in which room, with
// which model, how long it took, what the official client reported it cost, and where that client keeps its own
// record of the session. No message text, no file contents. Kept beside the activity file
// (~/Library/Application Support/AI Room/runs.jsonl); when it grows past a few megabytes the old lines move to
// runs.1.jsonl. This is the one place where every seat's runs look the same, including the Neon seat's, whose
// own records sit in a private folder other programs do not read.
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { clients, runFileFor } from './activity.mjs'

export const runSchema = 'airoom-run/1'
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null

export function runRecord(run, { room = null, home, folders } = {}) {
  const route = run.route ?? {}
  const tokens = ['tokensInput', 'tokensOutput', 'tokensThinking', 'tokensCacheRead'].some(key => number(route[key]) !== null)
    ? { input: number(route.tokensInput), output: number(route.tokensOutput), thinking: number(route.tokensThinking), cacheRead: number(route.tokensCacheRead) } : null
  const quotaUsed = [route.quotaUsedFiveHour, route.quotaUsedWeekly].some(value => number(value) !== null)
    ? { fiveHour: number(route.quotaUsedFiveHour), weekly: number(route.quotaUsedWeekly) } : null
  const started = Date.parse(run.startedAt ?? ''), finished = Date.parse(run.finishedAt ?? '')
  return {
    schema: runSchema, at: run.finishedAt ?? null, room: room ? { id: room.id ?? null, name: room.name ?? null } : null,
    seat: run.seat, client: clients[run.seat] ?? null, opId: run.opId, taskId: run.taskId, scope: run.scope ?? null,
    // done: a reply the room adopted; failed: sent but not adopted; stopped: Yan stopped it.
    state: run.state, model: run.model ?? null, effort: run.effort ?? null,
    sessionId: run.sessionId ?? null, runFile: runFileFor(run.seat, run.sessionId, { home, folders, startedAt: run.startedAt }),
    startedAt: run.startedAt ?? null, finishedAt: run.finishedAt ?? null,
    durationMs: Number.isFinite(started) && Number.isFinite(finished) ? Math.max(0, finished - started) : null,
    access: run.access ?? 'text', web: run.web === true,
    tokens, quotaUsed, creditsUsed: number(route.creditsUsed),
    contextUsed: number(route.contextUsed), contextWindow: number(route.contextWindow),
    quota: typeof route.quota === 'string' ? route.quota : null,
    // The official client's own version for this run, when it reported one.
    clientVersion: typeof route.clientVersion === 'string' ? route.clientVersion : null,
    steps: number(run.steps) ?? 0, changedFiles: number(run.changed) ?? 0,
  }
}

export function createRunLog(file, { maxBytes = 4 * 1024 * 1024, ...options } = {}) {
  return {
    file,
    append(run, extra = {}) {
      try {
        if (!existsSync(dirname(file))) mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
        try { if (statSync(file).size > maxBytes) renameSync(file, file.replace(/\.jsonl$/, '') + '.1.jsonl') } catch {}
        appendFileSync(file, JSON.stringify(runRecord(run, { ...options, ...extra })) + '\n', { mode: 0o600 })
      } catch { /* Best effort, like the activity file; the ledger stays the record. */ }
    },
  }
}

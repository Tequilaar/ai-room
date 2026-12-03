// Claude seat: sends through the official Claude Code CLI with the subscription login on this Mac.
// inspect() starts nothing. probe() checks the login, then opens the CLI for this turn and reads its
// effective model, effort, sandbox and usage before anything is sent. authorize() hands the room a
// single-use permit whose execute() writes the one message on that same process.
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access as reachable, mkdir } from 'node:fs/promises'
import { defaultBinary, openSession, pacerSetup, preflight, readCatalog, readLogin, sendTurn, subscriptionLogin, validSelection } from './send.mjs'
import { compose } from '../prompt.mjs'
import { seatDirectory as seatFolderOf } from '../../paths.mjs'
import { memoryPrompt, memorySummary, readDesktopMemory } from './memory.mjs'

// The seat's own folder, beside the room ledgers (see paths.mjs).
const seatDirectory = seatFolderOf('claude')
const blocked = (code, reason, facts = {}) => ({ provider: 'claude', state: 'blocked', code, reason, facts })
const ready = facts => ({ provider: 'claude', state: 'ready', code: 'ready', reason: '官方 CLI · 本机订阅登录', facts })

export function createClaudeSeat({ binary = defaultBinary(), spawnFn, cwd = seatDirectory, offline = () => process.env.AIROOM_OFFLINE === '1',
  pacer = pacerSetup(), home } = {}) {
  const desktopMemoryOf = folders => readDesktopMemory(folders, home ? { home } : {})
  const sending = () => offline() ? blocked('offline', '本次运行关闭了真实发送。') : null

  async function inspect({ selection } = {}) {
    if (!validSelection(selection)) {
      return blocked('claude_selection_required', '请为 Claude 选择完整型号（如 claude-sonnet-5-5）和档位（low、medium、high、xhigh、max）。')
    }
    try { await reachable(binary, constants.X_OK) } catch {
      return blocked('claude_cli_missing', '没有找到官方 Claude Code CLI。', { binary: '~/.local/bin/claude' })
    }
    return sending() ?? ready({ route: '官方 CLI · 本机订阅登录', loginChecked: false })
  }

  // Called when the seat is addressed. Nothing reaches the model unless every check passes.
  async function probe({ selection, signal, allowCredits, resumeSessionId, access = { level: 'text' } } = {}) {
    const report = await inspect({ selection })
    if (report.state !== 'ready') return report
    const login = await readLogin({ binary, spawnFn, signal })
    if (!login) return blocked('claude_login_unreadable', '官方 CLI 没有返回登录状态，未发送。')
    if (!subscriptionLogin(login)) return blocked('claude_not_subscription_login', '官方 CLI 当前不是订阅登录，未发送。', login)
    const files = { ...(access.level !== 'text' && access.workspace
      ? { level: access.level, workspace: access.workspace, folders: access.folders?.length ? [...access.folders] : [access.workspace] } : { level: 'text' }),
      ...(access.web === true ? { web: true } : {}), ...(access.suggest === true ? { suggest: true } : {}), ...(access.oneOff === true ? { oneOff: true } : {}) }
    // Yan's Claude Code memory for the room's folders, read now and added to this process's system prompt.
    const memory = access.desktopMemory === true ? desktopMemoryOf(Array.isArray(access.memoryFolders) ? access.memoryFolders : []) : null
    const memoryRoute = memory ? { desktopMemory: true, memoryChars: memory.chars, memorySources: memory.sources.length } : {}
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const start = async resume => {
      const sessionId = resume ?? randomUUID()
      let session
      try { session = openSession({ binary, spawnFn, cwd, selection, sessionId, resume: Boolean(resume), access: files, pacer, memory: memoryPrompt(memory) }) }
      catch { return { check: { ok: false, reason: '无法启动官方 Claude CLI' } } }
      signal?.addEventListener('abort', () => session.close(), { once: true })
      const check = await preflight(session, { selection, access: files, allowOverage: allowCredits === true })
      if (!check.ok) session.close()
      return { session, sessionId, check }
    }
    // Continue the seat's last session when the CLI still has it; otherwise open a new one.
    let opened = typeof resumeSessionId === 'string' && resumeSessionId ? await start(resumeSessionId) : null
    const resumed = Boolean(opened?.check.ok)
    if (!opened || opened.check.sessionLost) opened = await start(null)
    const { session, sessionId, check } = opened
    const facts = { loginChecked: true, ...login, ...(check.facts ?? {}), resumed, access: files.level, ...(files.web ? { web: true } : {}), ...memoryRoute }
    if (!check.ok) return blocked(check.quotaFull ? 'claude_quota_full' : 'claude_preflight', check.reason + '，未发送。', facts)
    let used = false
    return {
      ...ready(facts),
      dispose: async () => { if (!used) session.close() },
      authorize: async ({ taskId, opId, selection: chosen, scope } = {}) => {
        if (sending() || !validSelection(chosen) || chosen.model !== selection.model || chosen.effort !== selection.effort || session.closed) return null
        return {
          provider: 'claude', taskId, opId, model: chosen.model, effort: chosen.effort,
          nativeSessionId: sessionId, selectionEvidence: { model: 'request', effort: 'session' }, resumed,
          async execute({ text, handoffs, context, onText, onStopped, onProgress, onSuggestion, mentions, askedBy, roles, memory, review, persona, names, approve, onSteerReady, signal: turnSignal,
            attachments = [], plan = false, revised }) {
            const reply = { taskId, opId, nativeSessionId: sessionId }
            if (used) return { ...reply, stopped: '同一许可不能发送两次' }
            used = true
            // Images and PDFs go as the CLI's own blocks; the rest is described in the text.
            const media = attachments.filter(item => item.image || item.pdf)
            const listed = attachments.map(item => item.image || item.pdf ? { ...item, sent: true, image: Boolean(item.image), pdf: undefined } : item)
            const turn = await sendTurn(session, { selection: chosen, sessionId, signal: turnSignal, onText, onStopped, onProgress, onSuggestion,
              prompt: compose({ seat: 'claude', scope, text, handoffs, context, fresh: !resumed, access: files, mentions, askedBy, roles, memory, review, persona, names,
                attachments: listed, plan, revised }),
              allowOverage: allowCredits === true, access: files, approve, onSteerReady, pacer, media })
            if (!turn.ok) return { ...reply, stopped: turn.reason, route: { ...turn.route, ...memoryRoute }, activity: turn.activity }
            // The model comes from the reply; the effort was read from the CLI's applied settings before sending.
            return { ...reply, model: chosen.model, effort: facts.effort, text: turn.text, activity: turn.activity,
              route: { ...turn.route, ...(facts.quota && !turn.route.quota ? { quota: facts.quota } : {}), extraUsage: facts.extraUsage, ...memoryRoute },
              selectionEvidence: { model: 'response', effort: 'session' } }
          },
        }
      },
    }
  }

  async function catalog({ signal } = {}) {
    if (offline()) return null
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const items = await readCatalog({ binary, spawnFn, cwd, signal })
    if (!items) throw new Error('catalog_unavailable')
    return items
  }
  // What the desktop-memory switch would bring for these folders, as one line for the room's record.
  const desktopMemory = folders => memorySummary(desktopMemoryOf(folders), folders)
  return { inspect, probe, catalog, desktopMemory }
}

export const { inspect, probe, catalog, desktopMemory } = createClaudeSeat()

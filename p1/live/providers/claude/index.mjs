// Claude seat: sends through the official Claude Code CLI with the subscription login on this Mac.
// inspect() starts nothing. probe() asks the CLI which login it would use (no model request).
// authorize() hands the room a single-use permit whose execute() performs the one real turn.
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { defaultBinary, readCatalog, readLogin, runTurn, subscriptionLogin, validSelection } from './send.mjs'
import { compose } from '../prompt.mjs'

const seatDirectory = fileURLToPath(new URL('../../state/seats/claude/', import.meta.url))
const blocked = (code, reason, facts = {}) => ({ provider: 'claude', state: 'blocked', code, reason, facts })
const ready = facts => ({ provider: 'claude', state: 'ready', code: 'ready', reason: '官方 CLI · 本机订阅登录', facts })

export function createClaudeSeat({ binary = defaultBinary(), spawnFn, cwd = seatDirectory, offline = () => process.env.AIROOM_OFFLINE === '1' } = {}) {
  const sending = () => offline() ? blocked('offline', '本次运行关闭了真实发送。') : null

  async function inspect({ selection } = {}) {
    if (!validSelection(selection)) {
      return blocked('claude_selection_required', '请为 Claude 选择完整型号（如 claude-sonnet-5-5）和档位（low、medium、high、xhigh、max）。')
    }
    try { await access(binary, constants.X_OK) } catch {
      return blocked('claude_cli_missing', '没有找到官方 Claude Code CLI。', { binary: '~/.local/bin/claude' })
    }
    return sending() ?? ready({ route: '官方 CLI · 本机订阅登录', loginChecked: false })
  }

  // Called when the seat is addressed. Stops before any model request unless the CLI reports a subscription login.
  async function probe({ selection, signal } = {}) {
    const report = await inspect({ selection })
    if (report.state !== 'ready') return report
    const login = await readLogin({ binary, spawnFn, signal })
    if (!login) return blocked('claude_login_unreadable', '官方 CLI 没有返回登录状态，未发送。')
    if (!subscriptionLogin(login)) return blocked('claude_not_subscription_login', '官方 CLI 当前不是订阅登录，未发送。', login)
    return ready({ route: '官方 CLI · 本机订阅登录', loginChecked: true, ...login })
  }

  async function authorize({ taskId, opId, selection, allowCredits, scope, resumeSessionId, access = { level: 'text' } } = {}) {
    if (sending() || !validSelection(selection)) return null
    const resumed = typeof resumeSessionId === 'string' && resumeSessionId.length > 0
    const sessionId = resumed ? resumeSessionId : randomUUID()
    let used = false
    return {
      provider: 'claude', taskId, opId, model: selection.model, effort: selection.effort,
      nativeSessionId: sessionId, selectionEvidence: { model: 'request', effort: 'request' }, resumed,
      async execute({ text, handoffs, context, onText, mentions, askedBy, signal }) {
        const reply = { taskId, opId, nativeSessionId: sessionId }
        if (used) return { ...reply, stopped: '同一许可不能发送两次' }
        used = true
        await mkdir(cwd, { recursive: true, mode: 0o700 })
        const turn = await runTurn({ binary, spawnFn, cwd, selection, sessionId, prompt: compose({ seat: 'claude', scope, text, handoffs, context, fresh: !resumed, access, mentions, askedBy }), signal,
          allowOverage: allowCredits === true, resume: resumed, onText, access })
        if (!turn.ok) return { ...reply, stopped: turn.reason, route: turn.route, activity: turn.activity, ...(turn.sessionLost ? { sessionLost: true } : {}) }
        // The CLI reports the answering model. It does not report the effort, which stays "as requested".
        return { ...reply, model: selection.model, text: turn.text, route: turn.route, activity: turn.activity,
          selectionEvidence: { model: 'response', effort: 'request' } }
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
  return { inspect, probe, authorize, catalog }
}

export const { inspect, probe, authorize, catalog } = createClaudeSeat()

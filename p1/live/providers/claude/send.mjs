// One real turn through the official Claude Code CLI, using the login already on this Mac.
// The child gets a whitelisted environment (no ANTHROPIC_* or CLAUDE_CODE_* variables), no tools
// and no MCP servers. The model and effort are stated on the command line; the reply is accepted
// only when the CLI itself reports the same model for the same session.
import { spawn } from 'node:child_process'
import { userInfo } from 'node:os'
import { join } from 'node:path'

export const efforts = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])
// Full model IDs only. An alias such as "sonnet" resolves to another ID and would read as a silent change.
export const fullModelId = value => typeof value === 'string' && /^claude-[a-z0-9]+(?:-[a-z0-9]+)+$/.test(value)
export const validSelection = selection => fullModelId(selection?.model) && efforts.includes(selection?.effort)

export const defaultBinary = () => join(userInfo().homedir, '.local', 'bin', 'claude')
const isolation = Object.freeze(['--safe-mode', '--setting-sources', ''])
const seatNote = '你在 AI Room 群聊里担任 Claude 席位。这里没有工具，只用文字回复。'

export function cleanEnvironment() {
  const account = userInfo()
  return { HOME: account.homedir, USER: account.username, LOGNAME: account.username,
    PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', DISABLE_AUTOUPDATER: '1' }
}

export function turnArguments({ selection, sessionId, resume = false }) {
  return ['--print', '--verbose', '--output-format', 'stream-json', ...isolation,
    '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--append-system-prompt', seatNote,
    '--model', selection.model, '--effort', selection.effort, resume ? '--resume' : '--session-id', sessionId]
}
export const statusArguments = Object.freeze([...isolation, 'auth', 'status', '--json'])

// Keeps only enumerations and booleans. The native report also carries the e-mail and organisation.
export function summarizeLogin(report) {
  const text = value => typeof value === 'string' ? value : null
  return { loggedIn: report?.loggedIn === true, authMethod: text(report?.authMethod),
    apiProvider: text(report?.apiProvider), subscription: text(report?.subscriptionType),
    apiKeySource: text(report?.apiKeySource) }
}
export const subscriptionLogin = facts => facts.loggedIn && facts.authMethod === 'claude.ai' &&
  facts.apiProvider === 'firstParty' && Boolean(facts.subscription) &&
  (facts.apiKeySource === null || facts.apiKeySource === 'none')

function lines(onLine) {
  let buffer = ''
  return chunk => {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim()
      buffer = buffer.slice(end + 1)
      if (line) onLine(line)
    }
  }
}

// Reads the frames of exactly one turn. `stop` means the reply must not be used.
export function createTurnReader({ sessionId, model, allowOverage = false }) {
  let stopped = null
  let sessionLost = false
  let initialised = false
  let replied = false
  let result = null
  const route = { apiKeySource: null, provider: null, speed: null, fastMode: null,
    limitWindow: null, limitStatus: null, usingOverage: null, overageStatus: null, useCredits: allowOverage === true }
  const stop = reason => { stopped ??= reason }

  function push(frame) {
    if (stopped || !frame || typeof frame !== 'object') return
    if (typeof frame.session_id === 'string' && frame.session_id !== sessionId) return stop('回执属于另一个会话')
    if (frame.type === 'system' && frame.subtype === 'init') {
      route.apiKeySource = typeof frame.apiKeySource === 'string' ? frame.apiKeySource : null
      if (frame.model !== model) return stop('发送进程启动时的型号与手选不符（' + String(frame.model) + '）')
      if (route.apiKeySource !== 'none') return stop('发送进程报告了 API key 来源，不是订阅登录')
      if (!Array.isArray(frame.tools) || frame.tools.length || !Array.isArray(frame.mcp_servers) || frame.mcp_servers.length) {
        return stop('发送进程带有工具或 MCP 服务器')
      }
      initialised = true
    } else if (frame.type === 'system' && /refusal|fallback/.test(String(frame.subtype))) {
      stop('供应商拒绝或改用了候补型号')
    } else if (frame.type === 'rate_limit_event') {
      const info = frame.rate_limit_info ?? {}
      route.limitWindow = typeof info.rateLimitType === 'string' ? info.rateLimitType : null
      route.limitStatus = typeof info.status === 'string' ? info.status : null
      route.usingOverage = typeof info.isUsingOverage === 'boolean' ? info.isUsingOverage : null
      route.overageStatus = typeof info.overageStatus === 'string' ? info.overageStatus : null
      if (info.isUsingOverage === true && allowOverage !== true) stop('本次回复动用了订阅之外的超额用量')
    } else if (frame.type === 'assistant') {
      const message = frame.message
      if (frame.parent_tool_use_id) return stop('收到子任务的回复')
      if (message?.model !== model) return stop('应答型号与手选不符（' + String(message?.model) + '）')
      if (!Array.isArray(message.content) ||
          !message.content.every(block => ['text', 'thinking', 'redacted_thinking'].includes(block?.type))) {
        return stop('回复里出现了工具调用或未知内容')
      }
      replied = true
    } else if (frame.type === 'result') {
      if (result) return stop('收到多个终态')
      // The CLI ends like this, before any model request, when the session to continue no longer exists.
      if (!initialised && frame.is_error === true && frame.num_turns === 0) {
        sessionLost = true
        return stop('官方 CLI 找不到要接续的会话')
      }
      if (frame.subtype !== 'success' || frame.is_error !== false) return stop('官方 CLI 报告本轮未成功')
      if (frame.num_turns !== 1) return stop('本轮不止一次模型调用')
      const used = Object.entries(frame.modelUsage ?? {})
      if (!used.length || used.some(([name]) => name !== model)) return stop('用量记录里出现了手选之外的型号')
      route.provider = used.every(([, usage]) => usage?.provider === 'firstParty') ? 'firstParty' : 'other'
      if (route.provider !== 'firstParty') return stop('用量记录显示走的不是 Anthropic 直连渠道')
      route.fastMode = typeof frame.fast_mode_state === 'string' ? frame.fast_mode_state : null
      if (route.fastMode !== null && route.fastMode !== 'off') return stop('本轮不是标准速度')
      route.speed = typeof frame.usage?.speed === 'string' ? frame.usage.speed : null
      if (typeof frame.result !== 'string' || !frame.result.trim()) return stop('终态里没有正文')
      result = frame.result
    }
  }

  function finish() {
    if (!stopped && !initialised) stop('没有收到发送进程的启动回执')
    if (!stopped && (!replied || result === null)) stop('没有收到完整的回复和终态')
    return stopped ? { ok: false, reason: stopped, route: { ...route }, ...(sessionLost ? { sessionLost } : {}) }
      : { ok: true, text: result, route: { ...route } }
  }
  return { push, finish, get stopped() { return stopped } }
}

function endChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const fallback = setTimeout(() => child.kill('SIGKILL'), 1500)
  child.once('close', () => clearTimeout(fallback))
  child.kill('SIGTERM')
}

// Read-only: asks the CLI which login it would use. No model request.
export function readLogin({ binary = defaultBinary(), spawnFn = spawn, signal, timeoutMs = 15000 } = {}) {
  return new Promise(resolve => {
    let child, output = '', settled = false
    const done = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (child) endChild(child)
      resolve(value)
    }
    const cancel = () => done(null)
    const timer = setTimeout(() => done(null), timeoutMs)
    if (signal?.aborted) return done(null)
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      child = spawnFn(binary, statusArguments, { shell: false, stdio: ['ignore', 'pipe', 'ignore'], env: cleanEnvironment() })
    } catch { return done(null) }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { if (output.length < 65536) output += chunk })
    child.once('error', () => done(null))
    child.once('close', () => {
      try { done(summarizeLogin(JSON.parse(output))) } catch { done(null) }
    })
  })
}

// Sends one prompt and resolves with { ok, text | reason, route }. Never rejects and never retries.
export function runTurn({ binary = defaultBinary(), spawnFn = spawn, cwd, selection, sessionId, prompt,
  signal, allowOverage = false, resume = false, timeoutMs = 10 * 60 * 1000 }) {
  return new Promise(resolve => {
    const reader = createTurnReader({ sessionId, model: selection.model, allowOverage })
    let child, settled = false, ended = null
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (child) endChild(child)
      const mismatch = reader.stopped
      const outcome = reader.finish()
      resolve(ended ? { ok: false, reason: mismatch ?? ended, route: outcome.route } : resume ? outcome : { ...outcome, sessionLost: undefined })
    }
    const cancel = () => { ended = '本机已取消，远端结果未知'; done() }
    const timer = setTimeout(() => { ended = '等待回复超时，远端结果未知'; done() }, timeoutMs)
    if (signal?.aborted) return cancel()
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      child = spawnFn(binary, turnArguments({ selection, sessionId, resume }),
        { cwd, shell: false, stdio: ['pipe', 'pipe', 'ignore'], env: cleanEnvironment() })
    } catch { ended = '无法启动官方 Claude CLI'; return done() }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', lines(line => {
      let frame
      try { frame = JSON.parse(line) } catch { return }
      reader.push(frame)
      // A wrong model, key source or tool surface ends the child at once instead of waiting for the reply.
      if (reader.stopped) done()
    }))
    child.once('error', () => { ended = '无法启动官方 Claude CLI'; done() })
    child.once('close', done)
    child.stdin.on('error', () => {})
    child.stdin.end(prompt)
  })
}

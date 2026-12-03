// One real turn through the official Claude Code CLI, using the login already on this Mac.
// The child gets a whitelisted environment (no ANTHROPIC_* variables; of CLAUDE_CODE_* only the switch that keeps the CLI's own auto memory off), no tools
// and no MCP servers. The model and effort are stated on the command line; the reply is accepted
// only when the CLI itself reports the same model for the same session.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { userInfo } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { createWatchdog, turnIdleMs, turnMaxMs } from '../watchdog.mjs'

export const efforts = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])
// Full model IDs only. An alias such as "sonnet" resolves to another ID and would read as a silent change.
export const fullModelId = value => typeof value === 'string' && /^claude-[a-z0-9]+(?:-[a-z0-9]+)+$/.test(value)
export const validSelection = selection => fullModelId(selection?.model) && efforts.includes(selection?.effort)

export const defaultBinary = () => join(userInfo().homedir, '.local', 'bin', 'claude')
const isolation = Object.freeze(['--safe-mode', '--setting-sources', ''])
// Pacer's progress ring for this seat: Pacer's own MCP server (named pacer, so the tool is mcp__pacer__report_progress)
// and only its PreToolUse hook, which is what reads the progress. --safe-mode turns every MCP server and hook off,
// so a seat with Pacer runs without it; --setting-sources '' still keeps user and project settings out. Used only
// when the seat works with files and Pacer's files are on this Mac.
export const pacerTool = 'mcp__pacer__report_progress'
export function pacerSetup(home = userInfo().homedir, exists = existsSync) {
  const server = join(home, '.claude', 'pacer', 'plugin', 'pacer', 'progress_mcp.py')
  const hook = join(home, '.claude', 'pacer', 'hook.py')
  if (!exists(server) || !exists(hook)) return null
  const python = exists('/opt/homebrew/bin/python3') ? '/opt/homebrew/bin/python3' : '/usr/bin/python3'
  const quote = value => "'" + value.replace(/'/g, "'\\''") + "'"
  return { mcp: { command: python, args: ['-S', server, '--home', join(home, '.claude')] },
    hook: quote(python) + ' -S ' + quote(hook) + ' hook ' + quote(join(home, '.claude')) }
}
const pacerNote = '做多步任务时，可以调用 mcp__pacer__report_progress（参数 percent，0 到 100 的整数）报告大概完成了多少；只回一段文字时不用调用。'
const seatNotes = {
  text: '你在 AI Room 群聊里担任 Claude 席位。这里没有工具，只用文字回复。',
  read: '你在 AI Room 群聊里担任 Claude 席位。你只能读取房间工作文件夹里的文件，回复用文字。',
  write: '你在 AI Room 群聊里担任 Claude 席位。你可以读取和修改房间工作文件夹里的文件，回复用文字说明你做了什么。',
  ask: '你在 AI Room 群聊里担任 Claude 席位。你可以读取房间工作文件夹里的文件；修改文件和运行命令前会先请 Yan 批准，被拒绝时换个做法或说明原因。回复用文字说明你做了什么。',
}
// Tools per access level. File permissions are scoped to the room's working folder by the CLI's own rules.
// At the write level Claude may also run commands, but only inside the CLI's own command sandbox
// (macOS seatbelt): writes limited to its working folders, no unsandboxed fallback.
// At the ask level the same tools are offered, but edits and commands go to Yan first: the CLI asks the host
// (can_use_tool) for anything its rules do not already allow, and the room shows that as an approval card.
const writeTools = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash']
export const toolsFor = level => ({ read: ['Read', 'Glob', 'Grep'], write: writeTools, ask: writeTools })[level] ?? []
// The CLI's own search and page-reading tools, offered only to a seat whose web switch is on. Commands stay
// offline (the command sandbox), and the reply itself still has to come from the chosen model.
export const webTools = Object.freeze(['WebSearch', 'WebFetch'])
const webNote = '这一席开了联网：需要查最新资料时可以用 WebSearch 和 WebFetch，并在回复里注明来源。'
// Every tool a turn with this access may be offered, in one list.
export function toolsOf(access, pacer = null) {
  const files = access?.level !== 'text' && access?.workspace
  return [...(files ? toolsFor(access.level) : []), ...(files && pacer ? [pacerTool] : []), ...(access?.web === true ? webTools : [])]
}
export const foldersOf = access => access?.folders?.length ? access.folders : access?.workspace ? [access.workspace] : []
// Commands run in the CLI's own sandbox, which by itself only limits writing. Reading is limited too: nothing in
// the home folder is readable to a command except the room's folders, ~/.gitconfig (git will not start
// without it) and the CLI's own shell snapshots (every command first runs one: aliases, functions, options).
// The CLI's own Read, Glob and Grep are held to the folders by the permission rules.
export const sandboxReads = (access, home = userInfo().homedir) => ({ denyRead: [home],
  allowRead: [...foldersOf(access), join(home, '.gitconfig'), join(home, '.claude', 'shell-snapshots')] })
export function permissionSettings(access, pacer = null) {
  const scopes = foldersOf(access).map(folder => '/' + folder.replace(/\/+$/, '') + '/**')
  const allow = [...scopes.map(scope => 'Read(' + scope + ')'), ...(access.level === 'write' ? scopes.map(scope => 'Edit(' + scope + ')') : []), ...(pacer ? [pacerTool] : []),
    ...(access.web === true ? webTools : [])]
  const commands = access.level === 'write' || access.level === 'ask'
  return JSON.stringify({ permissions: { defaultMode: access.level === 'ask' ? 'default' : 'dontAsk', allow },
    ...(commands ? { sandbox: { enabled: true, autoAllowBashIfSandboxed: access.level === 'write', allowUnsandboxedCommands: false, filesystem: sandboxReads(access) } } : {}),
    ...(pacer ? { hooks: { PreToolUse: [{ matcher: pacerTool, hooks: [{ type: 'command', command: pacer.hook }] }] } } : {}) })
}
// True when a path given by the CLI stays inside the room's working folder.
export function insideFolder(path, folder) {
  if (typeof path !== 'string' || !path || typeof folder !== 'string') return false
  const full = normalize(isAbsolute(path) ? path : join(folder, path))
  const root = normalize(folder).replace(/\/+$/, '')
  return full === root || full.startsWith(root + '/')
}

// The one CLAUDE_CODE_* variable set: Claude Code's own auto memory stays off, so the seat neither loads a memory
// of its own folder nor writes one. Yan's memory comes in read only when the seat's switch is on (memory.mjs).
export function cleanEnvironment() {
  const account = userInfo()
  return { HOME: account.homedir, USER: account.username, LOGNAME: account.username,
    PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
}

export function turnArguments({ selection, sessionId, resume = false, access = { level: 'text' }, pacer = null, memory = '' }) {
  const files = access.level !== 'text' && access.workspace
  const ring = files && pacer ? pacer : null
  const web = access.web === true
  return ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages',
    ...(ring ? isolation.filter(flag => flag !== '--safe-mode') : isolation),
    '--tools', [...(files ? toolsFor(access.level) : []), ...(web ? webTools : [])].join(','), '--strict-mcp-config',
    // The CLI's own prediction of Yan's next message, emitted after the turn (only when the room asks this seat for it).
    ...(access.suggest === true ? ['--prompt-suggestions=true'] : []),
    '--mcp-config', JSON.stringify({ mcpServers: ring ? { pacer: ring.mcp } : {} }),
    ...(ring ? ['--allowedTools', pacerTool] : []),
    ...(files ? foldersOf(access).flatMap(folder => ['--add-dir', folder]) : []),
    ...(files || web ? ['--permission-mode', files && access.level === 'ask' ? 'default' : 'dontAsk', '--settings', permissionSettings(files ? access : { level: 'text', web }, ring)] : []),
    // The host answers permission prompts over this same stdio channel (as the official SDK does for canUseTool).
    ...(files && access.level === 'ask' ? ['--permission-prompt-tool', 'stdio'] : []),
    '--append-system-prompt', (web && !files ? seatNotes.text.replace('这里没有工具，只用文字回复。', '只用文字回复。') : seatNotes[files ? access.level : 'text']) + (ring ? pacerNote : '') + (web ? webNote : '') + (typeof memory === 'string' ? memory : ''),
    // A one-off ask (routing, a room summary) is not saved: nothing will continue it.
    ...(access.oneOff === true ? ['--no-session-persistence'] : []),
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
const percent = value => Number.isFinite(value) ? Math.round(value * 100) + '%' : null
// The subscription windows the CLI reported for this turn, as one line for the room.
export function quotaLine(windows) {
  const parts = [['five_hour', '5 小时窗口'], ['seven_day', '7 天窗口']]
    .map(([key, name]) => percent(windows?.[key]?.utilization) && name + '已用 ' + percent(windows[key].utilization)).filter(Boolean)
  return parts.length ? parts.join('，') : null
}

const describe = (name, input) => {
  const target = input?.file_path ?? input?.notebook_path ?? input?.path ?? input?.pattern ?? ''
  if (name === 'Bash') return ('运行 ' + String(input?.command ?? '')).slice(0, 300)
  if (name === pacerTool) return '报告进度（Pacer）' + (Number.isFinite(input?.percent) ? ' ' + input.percent + '%' : '')
  if (name === 'WebSearch') return ('搜索网页：' + String(input?.query ?? '')).slice(0, 300)
  if (name === 'WebFetch') return ('读取网页：' + String(input?.url ?? '')).slice(0, 300)
  const verb = { Read: '读取', Glob: '查找', Grep: '搜索', Edit: '修改', Write: '写入' }[name] ?? name
  return (verb + ' ' + String(target)).trim().slice(0, 300)
}

export function createTurnReader({ sessionId, model, allowOverage = false, onText, onProgress, tools = [], servers = [], web = false }) {
  let partial = ''
  const activity = []
  let stopped = null
  let sessionLost = false
  let initialised = false
  let steered = false
  let replied = false
  let result = null
  const route = { apiKeySource: null, provider: null, speed: null, fastMode: null,
    limitWindow: null, limitStatus: null, usingOverage: null, overageStatus: null, useCredits: allowOverage === true, quota: null }
  const stop = reason => { stopped ??= reason }

  function push(frame) {
    if (stopped || !frame || typeof frame !== 'object') return
    if (typeof frame.session_id === 'string' && frame.session_id !== sessionId) return stop('回执属于另一个会话')
    if (frame.type === 'system' && frame.subtype === 'init') {
      route.apiKeySource = typeof frame.apiKeySource === 'string' ? frame.apiKeySource : null
      // Which CLI version answered, so a reply refused right after an update can be told apart.
      if (typeof frame.claude_code_version === 'string') route.clientVersion = frame.claude_code_version.slice(0, 40)
      if (frame.model !== model) return stop('发送进程启动时的型号与手选不符（' + String(frame.model) + '）')
      if (route.apiKeySource !== 'none') return stop('发送进程报告了 API key 来源，不是订阅登录')
      const offered = Array.isArray(frame.tools) ? [...frame.tools].sort().join(',') : null
      const named = Array.isArray(frame.mcp_servers) ? frame.mcp_servers.map(server => String(server?.name)).sort().join(',') : null
      if (offered !== [...tools].sort().join(',') || named !== [...servers].sort().join(',')) {
        return stop('发送进程的工具或 MCP 服务器与这一席的权限不符')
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
      route.quota = quotaLine(info.unifiedWindows) ?? route.quota
      if (info.isUsingOverage === true && allowOverage !== true) stop('本次回复动用了订阅之外的超额用量')
    } else if (frame.type === 'stream_event') {
      // Partial text of the reply while it is generated. Only the final, checked reply is ever kept.
      const event = frame.event
      if (!frame.parent_tool_use_id && event?.type === 'message_start' && partial) partial += '\n\n'
      if (!frame.parent_tool_use_id && event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' &&
          typeof event.delta.text === 'string') {
        partial += event.delta.text
        onText?.(partial)
      }
    } else if (frame.type === 'assistant') {
      const message = frame.message
      if (frame.parent_tool_use_id) return stop('收到子任务的回复')
      if (message?.model !== model) return stop('应答型号与手选不符（' + String(message?.model) + '）')
      if (!Array.isArray(message.content) || !message.content.every(block => ['text', 'thinking', 'redacted_thinking'].includes(block?.type) ||
          (block?.type === 'tool_use' && tools.includes(block.name)))) {
        return stop('回复里出现了这一席不允许的工具调用或未知内容')
      }
      for (const block of message.content) {
        if (block.type !== 'tool_use') continue
        activity.push(describe(block.name, block.input))
        if (block.name === pacerTool && Number.isFinite(block.input?.percent)) { try { onProgress?.(block.input.percent) } catch {} }
      }
      // How much of the context window the latest model call used: its input (with cache) and output.
      const usage = message.usage
      if (usage && Number.isFinite(usage.input_tokens)) {
        route.contextUsed = usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0)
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
      // Without tools a turn is one model call; with file tools each tool result adds one.
      if (!tools.length && !steered && frame.num_turns !== 1) return stop('本轮不止一次模型调用')
      for (const denial of Array.isArray(frame.permission_denials) ? frame.permission_denials : []) {
        activity.push(('被拒绝：' + describe(denial?.tool_name, denial?.tool_input)).slice(0, 300))
      }
      // modelUsage covers the whole session. On --resume the CLI restores the earlier totals from its session
      // file, and those restored entries carry no provider (it is not saved there). Each model call made by
      // this process sets the provider on its model's entry, so the entries with a provider are what this turn
      // used; the others were checked in their own turns. A reply whose model has no provider here is refused.
      const used = Object.entries(frame.modelUsage ?? {}).filter(([, usage]) => usage && typeof usage === 'object' && 'provider' in usage)
      // The reply's own model is checked on every assistant frame above. With the web switch on, the CLI's page
      // reader may summarise a fetched page with its small helper model; that shows here and is kept on record.
      const others = used.filter(([name]) => name !== model).map(([name]) => name)
      if (!used.some(([name]) => name === model) || (others.length && !web)) return stop('用量记录里出现了手选之外的型号')
      if (others.length) route.helperModels = others.join('、').slice(0, 80)
      route.provider = used.every(([, usage]) => usage.provider === 'firstParty') ? 'firstParty' : 'other'
      const window = used.find(([name]) => name === model)?.[1]?.contextWindow
      if (Number.isFinite(window)) route.contextWindow = window
      if (route.provider !== 'firstParty') return stop('用量记录显示走的不是 Anthropic 直连渠道')
      route.fastMode = typeof frame.fast_mode_state === 'string' ? frame.fast_mode_state : null
      if (route.fastMode !== null && route.fastMode !== 'off') return stop('本轮不是标准速度')
      route.speed = typeof frame.usage?.speed === 'string' ? frame.usage.speed : null
      // What this turn used, as the CLI totals it for the turn: input that was not read from the cache (new
      // input and what was written to the cache), output, and input read from the cache.
      const usage = frame.usage
      if (usage && Number.isFinite(usage.input_tokens) && Number.isFinite(usage.output_tokens)) {
        route.tokensInput = usage.input_tokens + (Number.isFinite(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : 0)
        route.tokensOutput = usage.output_tokens
        route.tokensCacheRead = Number.isFinite(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : 0
        route.tokensText = ('输入 ' + route.tokensInput + ' · 输出 ' + route.tokensOutput + ' · 缓存 ' + route.tokensCacheRead).slice(0, 80)
      }
      if (typeof frame.result !== 'string' || !frame.result.trim()) return stop('终态里没有正文')
      result = frame.result
    }
  }

  function finish() {
    if (!stopped && !initialised) stop('没有收到发送进程的启动回执')
    if (!stopped && (!replied || result === null)) stop('没有收到完整的回复和终态')
    return stopped ? { ok: false, reason: stopped, route: { ...route }, activity: [...activity], ...(sessionLost ? { sessionLost } : {}) }
      : { ok: true, text: result, route: { ...route }, activity: [...activity] }
  }
  // A steered turn: the interrupted part is dropped and the reply to the added message is read instead.
  function restart() { partial = ''; replied = false; result = null; steered = true }
  return { push, finish, restart, note: line => activity.push(String(line).slice(0, 300)), get stopped() { return stopped } }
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

// One CLI process per turn, driven over stream-json: the room first asks the CLI for its effective
// settings and usage (control requests, no model call), and only then writes the message.
export function openSession({ binary = defaultBinary(), spawnFn = spawn, cwd, selection, sessionId, resume = false,
  access = { level: 'text' }, controlTimeoutMs = 20000, pacer = null, memory = '' }) {
  const child = spawnFn(binary, turnArguments({ selection, sessionId, resume, access, pacer, memory }),
    { cwd, shell: false, stdio: ['pipe', 'pipe', 'ignore'], env: cleanEnvironment() })
  const waiters = new Map()
  const listeners = new Set()
  const early = []
  let closed = false, serial = 0
  const fail = () => {
    if (closed) return
    closed = true
    for (const wake of waiters.values()) wake(null)
    waiters.clear()
    for (const listener of listeners) listener({ type: 'transport/closed' })
  }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', lines(line => {
    let frame
    try { frame = JSON.parse(line) } catch { return }
    if (frame?.type === 'control_response') {
      const id = frame.response?.request_id
      const wake = waiters.get(id)
      waiters.delete(id)
      return wake?.(frame.response)
    }
    // The CLI asking the host something (a permission prompt). Unanswered kinds are refused.
    if (frame?.type === 'control_request') {
      const id = frame.request_id
      Promise.resolve(session.onRequest?.(frame.request)).catch(() => null).then(answer => {
        if (closed) return
        child.stdin.write(JSON.stringify(answer ? { type: 'control_response', response: { subtype: 'success', request_id: id, response: answer } }
          : { type: 'control_response', response: { subtype: 'error', request_id: id, error: 'not supported by AI Room' } }) + '\n')
      })
      return
    }
    if (frame?.type === 'control_cancel_request') return
    if (listeners.size) for (const listener of listeners) listener(frame)
    else if (early.length < 50) early.push(frame)
  }))
  child.once('close', fail)
  child.once('error', fail)
  child.stdin.on('error', () => {})
  const session = {
    onRequest: null,
    control(request) {
      return new Promise(resolve => {
        if (closed) return resolve(null)
        const id = 'airoom-' + (++serial)
        const timer = setTimeout(() => { waiters.delete(id); resolve(null) }, controlTimeoutMs)
        waiters.set(id, reply => { clearTimeout(timer); resolve(reply) })
        child.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request }) + '\n')
      })
    },
    listen(listener) {
      listeners.add(listener)
      for (const frame of early.splice(0)) listener(frame)
      if (closed) listener({ type: 'transport/closed' })
      return () => listeners.delete(listener)
    },
    earlyFrames: () => [...early],
    write(message) { if (!closed) child.stdin.write(JSON.stringify(message) + '\n') },
    end() { if (!closed) child.stdin.end() },
    close() { fail(); endChild(child) },
    get closed() { return closed },
  }
  return session
}

const usageLine = limits => {
  const parts = [['five_hour', '5 小时窗口'], ['seven_day', '7 天窗口']]
    .map(([key, name]) => Number.isFinite(limits?.[key]?.utilization) && name + '已用 ' + Math.round(limits[key].utilization) + '%').filter(Boolean)
  return parts.length ? parts.join('，') : null
}

// Before the message: model and effort as the CLI applied them, the command sandbox when commands are allowed,
// and the plan windows with the state of extra usage. None of this is a model request.
export async function preflight(session, { selection, access = { level: 'text' }, allowOverage = false }) {
  const init = await session.control({ subtype: 'initialize' })
  if (!init || init.subtype !== 'success') {
    const lost = session.earlyFrames().some(frame => frame?.type === 'result' && frame.is_error === true && frame.num_turns === 0)
    return { ok: false, reason: lost ? '官方 CLI 找不到要接续的会话' : '官方 CLI 没有回应启动握手', sessionLost: lost }
  }
  const settings = (await session.control({ subtype: 'get_settings' }))?.response
  const applied = settings?.applied ?? {}
  const facts = { model: applied.model ?? null, effort: applied.effort ?? null, quota: null, extraUsage: null, sandbox: null }
  if (applied.model !== selection.model || applied.effort !== selection.effort) {
    return { ok: false, facts, reason: '发送前读到的设置是 ' + String(applied.model) + ' / ' + String(applied.effort) + '，与手选不符' }
  }
  if (toolsFor(access.level).includes('Bash')) {
    const box = settings?.effective?.sandbox
    // The sandbox must be on, with no way out, and keep the home folder unreadable except the room's folders.
    const wanted = sandboxReads(access)
    const reads = box?.filesystem ?? {}
    const has = (list, items) => Array.isArray(list) && items.every(item => list.includes(item))
    facts.sandbox = box?.enabled === true && box.allowUnsandboxedCommands === false && has(reads.denyRead, wanted.denyRead) &&
      Array.isArray(reads.allowRead) && reads.allowRead.every(item => wanted.allowRead.includes(item))
    if (!facts.sandbox) return { ok: false, facts, reason: '命令沙箱没有按要求生效（要开着、不能绕开、只能读房间的文件夹），不能让 Claude 运行命令' }
  }
  const usage = (await session.control({ subtype: 'get_usage' }))?.response
  const limits = usage?.rate_limits
  facts.quota = usageLine(limits)
  facts.extraUsage = typeof limits?.extra_usage?.is_enabled === 'boolean' ? limits.extra_usage.is_enabled : null
  const full = [limits?.five_hour?.utilization, limits?.seven_day?.utilization].some(value => Number.isFinite(value) && value >= 100)
  if (full && facts.extraUsage !== false && !allowOverage) {
    return { ok: false, facts, quotaFull: true, reason: '订阅额度窗口已满' + (facts.extraUsage ? '，账号开着超额用量，继续会扣费' : '，超额用量状态未知') }
  }
  return { ok: true, facts }
}

// Writes the message and reads the turn. Resolves with { ok, text | reason, route, activity }; never retries.
// Images and PDFs Yan attached go with the message as the CLI's own image and document blocks.
export const mediaBlocks = media => (media ?? []).map(item => item.image
  ? { type: 'image', source: { type: 'base64', media_type: item.image.type, data: item.image.data } }
  : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: item.pdf.data }, title: String(item.name ?? '').slice(0, 200) })
export function sendTurn(session, { selection, sessionId, prompt, signal, allowOverage = false, onText, onProgress, onStopped, onSuggestion,
  access = { level: 'text' }, timeoutMs = turnIdleMs, maxMs = turnMaxMs, approve, onSteerReady, pacer = null, media = [], suggestWaitMs = 20000 }) {
  return new Promise(resolve => {
    const files = access.level !== 'text' && access.workspace
    const ring = files && pacer
    const tools = toolsOf(access, ring)
    const reader = createTurnReader({ sessionId, model: selection.model, allowOverage, onText, onProgress, tools, servers: ring ? ['pacer'] : [], web: access.web === true })
    let settled = false, ended = null, steering = null
    // Given up after timeoutMs without a single frame from the CLI, or after maxMs in all (see watchdog.mjs).
    const dog = createWatchdog({ idleMs: timeoutMs, maxMs, expire: reason => { ended = reason; done() } })
    // Permission prompts: outside the folder, or for a seat that may not ask, the answer is no.
    // Otherwise Yan decides; waiting on Yan does not count against the reply timeout.
    session.onRequest = async request => {
      if (request?.subtype !== 'can_use_tool') return null
      const summary = describe(request.tool_name, request.input)
      const path = request.input?.file_path ?? request.input?.notebook_path ?? request.input?.path ?? request.blocked_path
      const outside = path !== undefined && path !== null && !foldersOf(access).some(folder => insideFolder(path, folder))
      // The web tools were switched on for this seat by Yan; a prompt for one of them is answered yes.
      if (access.web === true && webTools.includes(request.tool_name)) return { behavior: 'allow', updatedInput: request.input }
      if (access.level !== 'ask' || outside || typeof approve !== 'function' || !tools.includes(request.tool_name)) {
        reader.note('自动拒绝：' + summary)
        return { behavior: 'deny', message: outside ? '只能在房间的工作文件夹里操作。' : '这一席没有这项权限。' }
      }
      dog.pause()
      let allowed = false
      try { allowed = await approve({ tool: request.tool_name, kind: request.tool_name === 'Bash' ? 'command' : 'edit', summary }) === true } catch { allowed = false }
      if (!settled) dog.start()
      reader.note((allowed ? '已允许：' : '已拒绝：') + summary)
      return allowed ? { behavior: 'allow', updatedInput: request.input }
        : { behavior: 'deny', message: 'Yan 拒绝了这一步。请换个做法，或说明为什么需要它。' }
    }
    // Steering: stop the current reply and continue the same session with what Yan added.
    onSteerReady?.(async text => {
      if (settled || steering || typeof text !== 'string' || !text.trim()) return false
      steering = text
      const reply = await session.control({ subtype: 'interrupt' })
      if (reply?.subtype !== 'success') { steering = null; return false }
      return true
    })
    const done = () => {
      if (settled) return
      settled = true
      dog.stop()
      signal?.removeEventListener('abort', cancel)
      unlisten()
      session.close()
      const mismatch = reader.stopped
      const outcome = reader.finish()
      resolve(ended ? { ok: false, reason: mismatch ?? ended, route: outcome.route, activity: outcome.activity } : { ...outcome, sessionLost: undefined })
    }
    // With prompt suggestions on, the reply is handed back at once and the process stays a little longer: the
    // CLI sends its prediction of Yan's next message as a separate frame after the turn.
    const answerThenWait = () => {
      settled = true
      dog.stop()
      signal?.removeEventListener('abort', cancel)
      unlisten()
      session.onRequest = null
      resolve({ ...reader.finish(), sessionLost: undefined })
      let over = false
      const stop = () => { if (over) return; over = true; clearTimeout(limit); watch(); session.end(); setTimeout(() => session.close(), 500).unref?.() }
      const watch = session.listen(frame => {
        if (frame.type === 'transport/closed') return stop()
        if (frame.type !== 'prompt_suggestion') return
        if (typeof frame.suggestion === 'string' && frame.suggestion.trim()) { try { onSuggestion(frame.suggestion.trim().slice(0, 500)) } catch {} }
        stop()
      })
      const limit = setTimeout(stop, suggestWaitMs)
      limit.unref?.()
    }
    // Ask the CLI to stop the turn and report whether it confirmed, then end the process.
    const cancel = () => {
      if (settled) return
      ended = '本机已取消，远端结果未知'
      settled = true
      dog.stop()
      signal?.removeEventListener('abort', cancel)
      let confirmed = false
      const watch = session.listen(frame => { if (frame.type === 'result') confirmed = true })
      session.control({ subtype: 'interrupt' }).then(reply => {
        setTimeout(() => {
          watch(); unlisten(); session.close()
          onStopped?.(confirmed || reply?.subtype === 'success')
        }, 1500)
      })
      const outcome = reader.finish()
      resolve({ ok: false, reason: ended, route: outcome.route, activity: outcome.activity })
    }
    dog.start()
    const unlisten = session.listen(frame => {
      if (frame.type === 'transport/closed') return done()
      dog.touch()
      if (steering && frame.type === 'result') {
        const text = steering
        steering = null
        reader.restart()
        reader.note('Yan 中途补充：' + text)
        session.write({ type: 'user', session_id: sessionId, parent_tool_use_id: null,
          message: { role: 'user', content: [{ type: 'text', text: '（Yan 在你回复途中补充，请据此继续或调整你的回答）\n' + text }] } })
        return
      }
      reader.push(frame)
      if (reader.stopped) return done()
      if (frame.type === 'result' && access.suggest === true && typeof onSuggestion === 'function') return answerThenWait()
      if (frame.type === 'result') session.end()
    })
    if (signal?.aborted) return cancel()
    signal?.addEventListener('abort', cancel, { once: true })
    session.write({ type: 'user', session_id: sessionId, parent_tool_use_id: null, message: { role: 'user', content: [...mediaBlocks(media), { type: 'text', text: prompt }] } })
  })
}

// The model list the CLI offers this login. It comes from the SDK initialize handshake, which sends no
// model request; the child is ended as soon as the list arrives.
export function readCatalog({ binary = defaultBinary(), spawnFn = spawn, cwd, signal, timeoutMs = 20000 } = {}) {
  return new Promise(resolve => {
    let child, settled = false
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
      child = spawnFn(binary, ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', ...isolation,
        '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence'],
        { cwd, shell: false, stdio: ['pipe', 'pipe', 'ignore'], env: cleanEnvironment() })
    } catch { return done(null) }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', lines(line => {
      let frame
      try { frame = JSON.parse(line) } catch { return }
      if (frame?.type !== 'control_response' || frame.response?.request_id !== 'airoom-catalog') return
      const models = frame.response?.response?.models
      if (!Array.isArray(models)) return done(null)
      const seen = new Set()
      const items = []
      for (const entry of models) {
        const model = entry?.resolvedModel ?? entry?.value
        const efforts = Array.isArray(entry?.supportedEffortLevels) ? entry.supportedEffortLevels.filter(e => efforts_.includes(e)) : []
        if (entry?.value === 'default' || !fullModelId(model) || seen.has(model) || !efforts.length) continue
        seen.add(model)
        items.push({ model, label: typeof entry.displayName === 'string' ? entry.displayName : model, efforts })
      }
      done(items)
    }))
    child.once('error', () => done(null))
    child.once('close', () => done(null))
    child.stdin.on('error', () => {})
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'airoom-catalog', request: { subtype: 'initialize' } }) + '\n')
  })
}
const efforts_ = efforts

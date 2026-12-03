// Codex seat: one real turn through the official Codex CLI's app-server, using the ChatGPT login
// already on this Mac. The child gets a whitelisted environment (no OPENAI_API_KEY), a read-only
// sandbox, no plugins, apps, MCP servers or shell tool. Model and effort are stated when the thread
// is created and must be echoed back by the CLI before any message is sent.
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { closeSync, existsSync, openSync, readFileSync, readSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import { compose } from '../prompt.mjs'
import { seatDirectory as seatFolderOf } from '../../paths.mjs'
import { createWatchdog, turnIdleMs, turnMaxMs } from '../watchdog.mjs'

export const defaultBinary = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
// The seat's own folder, beside the room ledgers (see paths.mjs).
const seatDirectory = seatFolderOf('codex')
// Every thread of this seat starts in one fixed folder outside any repository, so they can be listed together
// instead of mixed with your own work. The room's working folder is added as the writable root; the fixed folder
// itself stays empty.
export const codexProject = join(userInfo().homedir, 'Library', 'Application Support', 'AI Room', 'AI Room 席位')
// The ChatGPT desktop app only lists threads under projects it made itself (its own project list, matched to the
// thread's folder); a project made by another program through the app-server is invisible there. So the seat
// never makes one. Yan adds this folder once as a project in the desktop app (any name; this one is suggested),
// and from then on the seat also files each new thread under that project, found by its folder.
export const codexProjectName = 'AI Room 席位'
const seatNotes = {
  text: '你在 AI Room 群聊里担任 Codex 席位。只用文字回复，不要运行命令、读写文件或调用任何工具。',
  read: '你在 AI Room 群聊里担任 Codex 席位。你只能在当前工作文件夹里读取文件和运行只读的查看命令，不要修改任何文件，不要访问网络。',
  write: '你在 AI Room 群聊里担任 Codex 席位。你可以在当前工作文件夹里读取和修改文件、运行必要的命令；不要改动这个文件夹以外的文件，不要访问网络。完成后简要说明你改了什么。',
  ask: '你在 AI Room 群聊里担任 Codex 席位。你可以在当前工作文件夹里读取和修改文件、运行必要的命令，但改文件和运行命令前会先请 Yan 批准；被拒绝时换个做法或说明原因。不要改动这个文件夹以外的文件，不要访问网络。',
}
// Shell and exec stay off unless the seat may work with files; everything else that reaches beyond the folder stays off.
const alwaysOff = ['apps', 'plugins', 'remote_plugin', 'hooks', 'browser_use', 'browser_use_external',
  'computer_use', 'in_app_browser', 'image_generation', 'view_image', 'multi_agent', 'memories', 'goals', 'sleep_tool',
  'skill_search', 'tool_suggest', 'fast_mode', 'ultrafast_mode']
// MCP servers from ~/.codex/config.toml stay loaded even with mcp_servers={} on the command line; each one is
// switched off by name instead. Only the user's Pacer progress server is kept. probe() checks the result.
export const allowedMcp = Object.freeze(['pacer_progress'])
export function configuredMcpServers(file = join(userInfo().homedir, '.codex', 'config.toml')) {
  let text
  try { text = readFileSync(file, 'utf8') } catch { return [] }
  return [...new Set([...text.matchAll(/^\[mcp_servers\.([A-Za-z0-9_-]+)\]\s*$/gm)].map(match => match[1]))]
}
// Web search is Codex's own tool and asks no approval, so it is switched off in the configuration itself unless
// the seat's web switch is on; commands stay offline either way (the sandbox has no network access).
// Desktop memory: with the seat's switch on, Codex's memories feature is left on so a thread uses the memory
// summary Yan's Codex desktop app already made (~/.codex/memories), and making new memories is switched off
// for this process, so it starts no memory jobs (those are model calls of their own). Off, the feature is off.
// What commands may read and write, when the seat works with files. Codex's plain sandboxes only limit writing:
// a "read-only" command could still read any file of Yan's. So the seat runs under a permission profile of its
// own, defined on the command line: the system's own files (":minimal"), the temporary folder, Homebrew and
// /usr/local (where the usual tools are), Yan's ~/.gitconfig (git will not start without it), and the room's
// folders, read only or writable by the seat's level. Everything else in the home folder is unreadable.
export const seatProfile = 'airoom'
export function profileEntries(level, folders = [], home = userInfo().homedir, exists = existsSync) {
  const mode = level === 'read' ? 'read' : 'write'
  return { ':minimal': 'read', ':tmpdir': 'write',
    ...Object.fromEntries(['/opt/homebrew', '/usr/local', join(home, '.gitconfig')].filter(path => exists(path)).map(path => [path, 'read'])),
    ...Object.fromEntries(folders.map(folder => [folder, mode])) }
}
const tomlString = value => '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\x00-\x1f\x7f]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')) + '"'
const profileArguments = (level, folders) => level === 'text' || !folders.length ? []
  : ['-c', 'default_permissions=' + tomlString(seatProfile), '-c', 'permissions.' + seatProfile + '.filesystem={' +
    Object.entries(profileEntries(level, folders)).map(([path, mode]) => tomlString(path) + '=' + tomlString(mode)).join(',') + '}']
export const argumentsFor = (level = 'text', servers = configuredMcpServers(), web = false, memory = false, folders = []) => Object.freeze([
  '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"', '-c', 'notify=[]', ...profileArguments(level, folders),
  '-c', 'check_for_update_on_startup=false', '-c', 'web_search="' + (web ? 'live' : 'disabled') + '"',
  ...(memory ? ['-c', 'memories.generate_memories=false', '-c', 'memories.use_memories=true'] : []),
  ...servers.filter(name => !allowedMcp.includes(name)).flatMap(name => ['-c', 'mcp_servers.' + name + '.enabled=false']),
  ...[...(level === 'text' ? ['shell_tool', 'unified_exec'] : []), ...alwaysOff.filter(name => !(memory && name === 'memories'))].flatMap(name => ['--disable', name]),
  'app-server', '--listen', 'stdio://'])
export const launchArguments = argumentsFor('text', [])
// Paths are normalised first, so "folder/../elsewhere" does not count as inside.
const inside = (path, folder) => {
  if (typeof path !== 'string' || !isAbsolute(path) || typeof folder !== 'string') return false
  const target = normalize(path), base = normalize(folder).replace(/\/+$/, '')
  return target === base || target.startsWith(base + '/')
}
export function cleanEnvironment() {
  const account = userInfo()
  return { HOME: account.homedir, USER: account.username, LOGNAME: account.username, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }
}

const explicit = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value) &&
  !/^(?:auto|default|latest)$/i.test(value)
export const validSelection = selection => explicit(selection?.model) && explicit(selection?.effort)
const subscriptionPlans = ['go', 'plus', 'pro', 'prolite', 'promax']
const toolItems = ['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall', 'subAgentActivity',
  'webSearch', 'imageView', 'imageGeneration', 'functionCallOutput']
const allowedItems = (level, web = false) => [...(({ read: ['commandExecution', 'fileChange'], write: ['commandExecution', 'fileChange'], ask: ['commandExecution', 'fileChange'] })[level] ?? []),
  ...(web ? ['webSearch'] : [])]
// Predicting Yan's next message, the way the official app makes its side generations: an ephemeral fork of the
// seat's thread in prediction mode (it inherits the thread's context, so little is read anew), one turn there
// with a fixed answer shape, and the fork is dropped. The seat's own thread never sees the request.
export const predictionPrompt = '（这不是 Yan 发来的消息，是 AI Room 的内部请求：不要执行任何操作，不要调用工具。）根据到目前为止的对话，预测 Yan 最可能发出的下一条消息。' +
  '用 Yan 自己的口吻和语言，写成可以直接发出去的一句话，不超过 60 个字；不要解释。实在猜不出时 next 留空。只输出 JSON：{"next":"……"}'
const predictionShape = { type: 'object', properties: { next: { type: 'string' } }, required: ['next'], additionalProperties: false }
const webNote = '这一席开了联网：需要查最新资料时可以用你自带的网页搜索，并在回复里注明来源；命令仍然不能联网。'
const memoryNote = '这一席带着 Yan 在 Codex 桌面端的记忆，用得上时可以参考。群聊里另外两席也会看到你的回复，没有必要时不要复述记忆里的私人细节。'
// At the ask level Codex asks before commands and file changes (approval policy "untrusted"); Yan answers in the room.
// A text-only seat also runs with "untrusted", so any command or file change must be asked for first; the
// seat declines every such request itself, nothing runs, and Codex goes on answering in text.
const policyFor = level => level === 'ask' || level === 'text' ? 'untrusted' : 'never'
// The one MCP call let through: the user's own Pacer progress report (a percentage shown in the Pacer app).
const pacerReport = item => item?.type === 'mcpToolCall' && /pacer/i.test(String(item.server)) && item.tool === 'report_progress'
const changeVerb = kind => ({ add: '新建', delete: '删除', update: '修改' })[kind?.type] ?? '改动'
const blocked = (code, reason, facts = {}) => ({ provider: 'codex', state: 'blocked', code, reason, facts })
// The CLI's own version out of its user agent ("…/0.98.0 (…)"); null when it has none.
export const versionIn = agent => /\/(\d+\.\d+[\w.+-]*)/.exec(String(agent ?? ''))?.[1]?.slice(0, 40) ?? null

// The folder a thread was created in, from the first line (session metadata) of its own record file. On resume
// Codex reports the folder it is given now, not that one. Only the first 256 KB are read; null when unknown.
function createdIn(path) {
  if (typeof path !== 'string' || !path.endsWith('.jsonl')) return null
  let handle
  try {
    handle = openSync(path, 'r')
    const buffer = Buffer.alloc(256 * 1024)
    const size = readSync(handle, buffer, 0, buffer.length, 0)
    const first = buffer.subarray(0, size).toString('utf8').split('\n', 1)[0]
    const cwd = JSON.parse(first)?.payload?.cwd
    return typeof cwd === 'string' ? cwd : null
  } catch { return null } finally { if (handle !== undefined) closeSync(handle) }
}

// Newline-delimited JSON-RPC (without the jsonrpc member) over the child's stdio.
function connect(child, timeoutMs) {
  const calls = new Map()
  const listeners = new Set()
  let serial = 0, buffer = '', closed = false
  const fail = () => {
    if (closed) return
    closed = true
    for (const call of calls.values()) { clearTimeout(call.timer); call.reject(new Error('codex_transport_closed')) }
    calls.clear()
    for (const listener of listeners) listener('transport/closed', {})
  }
  const write = message => { if (!closed) child.stdin.write(JSON.stringify(message) + '\n', error => { if (error) fail() }) }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim()
      buffer = buffer.slice(end + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { return fail() }
      if (typeof message?.method === 'string') {
        if (Object.hasOwn(message, 'id')) {
          // Approval requests may be answered by the turn that is running (Yan decides); tool calls,
          // token refreshes and anything else are never answered on the user's behalf.
          const refuse = () => {
            write({ id: message.id, error: { code: -32601, message: 'Client action is disabled' } })
            for (const listener of listeners) listener('server/request', { method: message.method, ...(message.params ?? {}) })
          }
          // A handler that declines at once (returns null) is refused in order, before any later message is read.
          const answer = link.onRequest?.(message.method, message.params ?? {}) ?? null
          if (!answer) refuse()
          else Promise.resolve(answer).catch(() => null).then(result => result ? write({ id: message.id, result }) : refuse())
        } else for (const listener of listeners) listener(message.method, message.params ?? {})
        continue
      }
      const call = calls.get(message?.id)
      if (!call) continue
      calls.delete(message.id)
      clearTimeout(call.timer)
      if (message.error || !Object.hasOwn(message, 'result')) call.reject(new Error('codex_rpc_rejected'))
      else call.resolve(message.result)
    }
  })
  child.stdin.on('error', fail)
  child.once('error', fail)
  child.once('close', fail)
  const link = {
    onRequest: null,
    call(method, params) {
      if (closed) return Promise.reject(new Error('codex_transport_closed'))
      const id = ++serial
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { calls.delete(id); reject(new Error('codex_rpc_timeout')) }, timeoutMs)
        calls.set(id, { resolve, reject, timer })
        write({ id, method, params })
      })
    },
    notify: method => write({ method }),
    listen(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    get closed() { return closed },
    close() {
      fail()
      if (child.exitCode !== null || child.signalCode !== null) return
      const fallback = setTimeout(() => child.kill('SIGKILL'), 1500)
      child.once('close', () => clearTimeout(fallback))
      child.kill('SIGTERM')
    },
  }
  return link
}

// When the account holds credits, a turn that crosses the plan window would start spending them.
// Stop a little before the window is full so that a normal turn cannot cross it.
export const creditMargin = 95
const limitsOf = reply => {
  const bucket = reply?.rateLimitsByLimitId?.codex ?? reply?.rateLimits ?? null
  const used = window => Number.isFinite(window?.usedPercent) ? window.usedPercent : null
  const hasCredits = typeof bucket?.credits?.hasCredits === 'boolean' ? bucket.credits.hasCredits : null
  const ceiling = hasCredits === false ? 100 : creditMargin
  return {
    primaryUsedPercent: used(bucket?.primary), secondaryUsedPercent: used(bucket?.secondary),
    limitReached: bucket && used(bucket.primary) !== null
      ? bucket.rateLimitReachedType != null || used(bucket.primary) >= ceiling || used(bucket.secondary) >= ceiling : null,
    hasCredits,
    creditsBalance: typeof bucket?.credits?.balance === 'string' ? bucket.credits.balance : null,
  }
}
// Plain readings only: these go into the room's receipt.
const quotaOf = limits => limits?.primaryUsedPercent == null ? null : '额度窗口已用 ' + limits.primaryUsedPercent + '%'
const routeOf = (plan, before, after, extra = {}) => ({
  quota: quotaOf(after ?? before),
  login: 'chatgpt', plan, limitUsedBefore: before.primaryUsedPercent === null ? null : before.primaryUsedPercent + '%',
  limitUsedAfter: after?.primaryUsedPercent == null ? null : after.primaryUsedPercent + '%',
  hasCredits: before.hasCredits,
  creditsBalanceChanged: before.creditsBalance === null || !after || after.creditsBalance === null
    ? null : before.creditsBalance !== after.creditsBalance,
  ...extra,
})

export function createCodexSeat({ binary = defaultBinary, spawnFn = spawn, cwd = seatDirectory, project = codexProject, rpcTimeoutMs = 20000,
  turnTimeoutMs = turnIdleMs, turnMaxMs: turnLimitMs = turnMaxMs, offline = () => process.env.AIROOM_OFFLINE === '1', predictTimeoutMs = 30000 } = {}) {

  // The project Yan made for the seat's folder in the desktop app (see codexProjectName), when there is one. Once
  // found it is kept for this run of AI Room; until then each new thread looks again, so a project added while
  // AI Room is open is used from the next thread on. Nothing is ever created here, and a failure only means the
  // thread is not filed under the project, never that the turn stops.
  let projectId = null, lookingUp = null
  async function findProject(link) {
    let cursor, newest = null
    for (let page = 0; page < 20; page++) {
      const list = await link.call('project/list', { limit: 100, ...(cursor ? { cursor } : {}) })
      for (const item of Array.isArray(list?.data) ? list.data : []) {
        const ours = typeof item?.id === 'string' && (item.roots ?? []).some(root => typeof root?.path === 'string' && normalize(root.path) === normalize(project))
        if (ours && (!newest || (Number(item.createdAt) || 0) > (Number(newest.createdAt) || 0))) newest = item
      }
      cursor = list?.nextCursor
      if (typeof cursor !== 'string' || !cursor) break
    }
    return newest?.id ?? null
  }
  const seatProject = link => projectId ? Promise.resolve(projectId)
    : (lookingUp ??= findProject(link).then(id => (projectId = id), () => null).finally(() => { lookingUp = null }))
  // Files a thread under the project when it is not there yet (a thread from before, or one started without it).
  async function fileUnderProject(link, thread, id) {
    if (!id || !thread?.id || thread.projectId === id) return
    try { await link.call('thread/metadata/update', { threadId: thread.id, projectId: id }) } catch {}
  }

  async function inspect({ selection } = {}) {
    if (!validSelection(selection)) return blocked('selection_required', '请先为 Codex 选择具体型号和推理档位。')
    try { await access(binary, constants.X_OK) } catch {
      return blocked('codex_cli_missing', '没有找到官方 Codex CLI（ChatGPT 桌面应用内置）。')
    }
    if (offline()) return blocked('offline', '本次运行关闭了真实发送。')
    return { provider: 'codex', state: 'ready', code: 'ready', reason: '官方 CLI · 本机 ChatGPT 登录', facts: { loginChecked: false } }
  }

  // Called when the seat is addressed. Opens the official app-server, reads the account, the usage
  // window and the model catalogue (no model request), and hands the room authorize() and dispose().
  async function probe({ selection, signal, allowCredits, access = { level: 'text' } } = {}) {
    const report = await inspect({ selection })
    if (report.state !== 'ready') return report
    const credits = allowCredits === true
    const files = { ...(access.level !== 'text' && access.workspace
      ? { level: access.level, workspace: access.workspace, folders: access.folders?.length ? [...access.folders] : [access.workspace] } : { level: 'text' }),
      ...(access.web === true ? { web: true } : {}), ...(access.desktopMemory === true ? { desktopMemory: true } : {}), ...(access.suggest === true ? { suggest: true } : {}),
      ...(access.oneOff === true ? { oneOff: true } : {}) }
    let link
    const stop = (code, reason, facts) => { link?.close(); return blocked(code, reason, facts) }
    try {
      await mkdir(cwd, { recursive: true, mode: 0o700 })
      if (signal?.aborted) return blocked('probe_cancelled', '已中止本机 Codex 检查。')
      const child = spawnFn(binary, argumentsFor(files.level, configuredMcpServers(), files.web === true, files.desktopMemory === true, files.folders ?? []), { cwd, shell: false, stdio: ['pipe', 'pipe', 'ignore'], env: cleanEnvironment() })
      link = connect(child, rpcTimeoutMs)
      signal?.addEventListener('abort', () => link.close(), { once: true })
      // Projects, prediction mode and reading a thread's memory are part of the app-server's experimental interface.
      const hello = await link.call('initialize', { clientInfo: { name: 'ai_room', title: 'AI Room', version: '1' }, capabilities: { experimentalApi: true } })
      link.notify('initialized')
      // Which Codex answered (from its user agent), so a reply refused right after an update can be told apart.
      const clientVersion = versionIn(hello?.userAgent)
      const { account } = await link.call('account/read', { refreshToken: false })
      if (account?.type !== 'chatgpt') return stop('codex_not_chatgpt_login', '官方 CLI 当前不是 ChatGPT 登录，未发送。', { accountKind: typeof account?.type === 'string' ? account.type : null })
      const plan = typeof account.planType === 'string' ? account.planType : null
      if (!subscriptionPlans.includes(plan)) return stop('codex_plan_unconfirmed', '官方 CLI 报告的不是个人订阅计划，未发送。', { plan })
      // Every MCP server this session could call must be on the allowed list, or nothing is sent.
      const servers = await link.call('mcpServerStatus/list', { limit: 100 })
      const live = (Array.isArray(servers?.data) ? servers.data : []).filter(server => Object.keys(server?.tools ?? {}).length).map(server => String(server.name))
      const stray = live.filter(name => !allowedMcp.includes(name))
      if (stray.length) return stop('codex_mcp_not_off', 'Codex 会话里还有没关掉的 MCP 服务器（' + stray.join('、') + '），未发送。', { mcp: live })
      // Web search asks no approval, so the CLI itself must report it in the state this seat wants: off, or live
      // for a seat whose web switch is on.
      const config = (await link.call('config/read', { includeLayers: false }))?.config ?? {}
      const webSearch = config.web_search ?? null
      if (webSearch !== (files.web ? 'live' : 'disabled')) {
        return stop('codex_web_not_set', 'Codex 的网页搜索设置是 ' + String(webSearch) + '，应为 ' + (files.web ? 'live' : 'disabled') + '，未发送。', { webSearch })
      }
      // Memory the same way: off, the feature is off; on, it is on, used, and not generating anything.
      const memoryOn = files.desktopMemory === true
      const memorySet = memoryOn
        ? config.features?.memories === true && config.memories?.use_memories === true && config.memories?.generate_memories === false
        : config.features?.memories !== true
      if (!memorySet) return stop('codex_memory_not_set', memoryOn ? 'Codex 的记忆设置不是“只读、不生成”，未发送。' : 'Codex 的记忆功能没有关掉，未发送。')
      // With file access, the permission profile must read back exactly as asked: these paths, these modes, nothing more.
      if (files.level !== 'text') {
        const { glob_scan_max_depth: _, ...seen } = config.permissions?.[seatProfile]?.filesystem ?? {}
        const wanted = profileEntries(files.level, files.folders ?? [])
        const same = config.default_permissions === seatProfile && Object.keys(seen).length === Object.keys(wanted).length &&
          Object.entries(wanted).every(([path, mode]) => seen[path] === mode)
        if (!same) return stop('codex_permissions_not_set', 'Codex 命令能读写的范围没有按房间的文件夹设好，未发送。')
      }
      const before = limitsOf(await link.call('account/rateLimits/read', {}))
      const { creditsBalance, ...readings } = before
      const facts = { loginChecked: true, login: 'chatgpt', plan, ...readings, useCredits: credits, quota: quotaOf(before), mcp: live, webSearch, ...(clientVersion ? { clientVersion } : {}) }
      if (before.limitReached !== false && !credits) {
        return stop('codex_limit_reached', '订阅额度窗口已接近用尽或无法读取，继续发送可能动用 credits，未发送。', facts)
      }
      let entry = null, cursor
      for (let page = 0; page < 20 && !entry; page++) {
        const list = await link.call('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) })
        entry = Array.isArray(list?.data) ? list.data.find(item => item?.model === selection.model) ?? null : null
        cursor = list?.nextCursor
        if (typeof cursor !== 'string' || !cursor) break
      }
      if (!entry) return stop('codex_model_unavailable', '当前账号的型号目录里没有 ' + selection.model + '，未发送。', facts)
      const efforts = Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts.map(row => row?.reasoningEffort) : []
      if (!efforts.includes(selection.effort)) {
        return stop('codex_effort_unavailable', selection.model + ' 不支持档位 ' + selection.effort + '（可选：' + efforts.join('、') + '），未发送。', facts)
      }
      // A cancelled turn may still be waiting for Codex to confirm the stop; the connection closes after that.
      const stopping = { done: null, predicting: null }
      return { ...report, facts, authorize: input => authorize(link, plan, before, credits, { ...files, ...(clientVersion ? { clientVersion } : {}) }, input, stopping),
        // A prediction still being made keeps the connection; the room does not wait for it.
        dispose: async () => { await stopping.done; if (stopping.predicting) stopping.predicting.finally(() => link.close()); else link.close() } }
    } catch {
      return stop(signal?.aborted ? 'probe_cancelled' : 'codex_status_unavailable',
        signal?.aborted ? '已中止本机 Codex 检查。' : '没有从官方 Codex CLI 读到完整的账号状态，未发送。')
    }
  }

  // Creates the native thread (still no model request). The CLI must echo the model and effort.
  async function authorize(link, plan, before, credits, files, { taskId, opId, selection, scope, resumeSessionId } = {}, stopping = {}) {
    if (offline() || !validSelection(selection) || link.closed) return null
    // Commands run in Codex's own sandbox under the seat's permission profile (see profileEntries).
    await mkdir(project, { recursive: true, mode: 0o700 })
    const where = !files.workspace ? '' : files.folders.length > 1
      ? '房间的工作文件夹是 ' + files.folders.join('、') + '（第一个是主文件夹，都不是当前目录）：读写文件和运行命令都用这些绝对路径，不要在当前目录里建文件。'
      : '房间的工作文件夹是 ' + files.workspace + '（不是当前目录）：读写文件和运行命令都用这个绝对路径，不要在当前目录里建文件。'
    const session = { model: selection.model, cwd: project, approvalPolicy: policyFor(files.level),
      ...(files.level === 'text' ? { sandbox: 'read-only' } : { permissions: seatProfile }),
      developerInstructions: seatNotes[files.level] + where + (files.web ? webNote : '') + (files.desktopMemory ? memoryNote : ''),
      config: { model_reasoning_effort: selection.effort, web_search: files.web ? 'live' : 'disabled' } }
    let start = null, resumed = false
    const filedUnder = await seatProject(link)
    if (typeof resumeSessionId === 'string' && resumeSessionId) {
      // Continue the seat's previous thread when the CLI still has it and echoes the same choice; otherwise start anew.
      try {
        const again = await link.call('thread/resume', { ...session, threadId: resumeSessionId, excludeTurns: true })
        // A thread started in another folder (before every thread moved to the fixed project) is not continued,
        // so the Codex app lists the seat's conversation under the one project from now on.
        const sameProject = createdIn(again?.thread?.path) === null || normalize(createdIn(again.thread.path)) === normalize(project)
        if (again?.thread?.id === resumeSessionId && again.model === selection.model && again.reasoningEffort === selection.effort && sameProject) {
          start = again
          resumed = true
        }
      } catch {}
    }
    // A one-off ask (routing, a room summary) runs in a thread that is never saved, so it is in no list.
    const ephemeral = files.oneOff === true
    if (!start && filedUnder && !ephemeral) {
      // A project that is gone (Yan deleted it) must not stop the turn: the thread then starts without one.
      try { start = await link.call('thread/start', { ...session, ephemeral: false, projectId: filedUnder }) } catch { projectId = null }
    }
    try {
      start ??= await link.call('thread/start', { ...session, ephemeral })
    } catch { return blocked('codex_thread_unavailable', '官方 Codex CLI 没有建立会话，未发送。') }
    if (!ephemeral) await fileUnderProject(link, start?.thread, projectId && filedUnder)
    const threadId = start?.thread?.id
    if (typeof threadId !== 'string' || !threadId) return blocked('codex_thread_unavailable', '官方 Codex CLI 没有返回会话编号，未发送。')
    if (start.model !== selection.model || start.reasoningEffort !== selection.effort) {
      return blocked('codex_selection_mismatch', '官方 CLI 建立的会话是 ' + String(start.model) + ' / ' + String(start.reasoningEffort) + '，与手选不符，未发送。')
    }
    if (files.level !== 'text' && start.activePermissionProfile?.id !== seatProfile) {
      return blocked('codex_permissions_not_set', '官方 CLI 建立的会话没有用这一席的读写范围，未发送。')
    }
    // What memory this thread will use, as Codex reports it (no model request; experimental, so only answered when
    // the connection asked for that). On, it must be readable. Off, the feature itself was checked off above, and
    // a summary that is readable anyway stops the seat.
    let summary = null
    try { summary = (await link.call('thread/memory/read', { threadId }))?.summary ?? null } catch {
      if (files.desktopMemory) return blocked('codex_memory_unreadable', '没有从官方 Codex CLI 读到这次会话用的记忆，未发送。')
    }
    if (!files.desktopMemory && summary !== null) return blocked('codex_memory_not_set', '这一席没开桌面端记忆，但 Codex 会话里有记忆，未发送。')
    const memoryRoute = { ...(files.desktopMemory ? { desktopMemory: true, memoryChars: typeof summary === 'string' ? summary.length : 0 } : {}),
      ...(files.clientVersion ? { clientVersion: files.clientVersion } : {}) }
    let used = false
    return {
      provider: 'codex', taskId, opId, model: selection.model, effort: selection.effort, nativeSessionId: threadId,
      selectionEvidence: { model: 'session', effort: 'session' }, resumed,
      execute: ({ text, handoffs, context, onText, onStopped, onProgress, onSuggestion, mentions, askedBy, roles, memory, review, persona, names, approve, onSteerReady, signal,
        attachments = [], plan: planOnly = false, revised }) => {
        const reply = { taskId, opId, nativeSessionId: threadId }
        if (used) return { ...reply, stopped: '同一许可不能发送两次' }
        used = true
        // Images go as Codex's own local-image input; PDFs and other binary files are named only.
        const images = attachments.filter(item => item.image).map(item => item.path)
        const listed = attachments.map(item => item.image ? { ...item, sent: true, image: true } : item.pdf ? { ...item, pdf: undefined } : item)
        return runTurn({ link, threadId, selection, prompt: compose({ seat: 'codex', scope, text, handoffs, context, fresh: !resumed, access: files, mentions, askedBy, roles, memory, review, persona, names,
          attachments: listed, plan: planOnly, revised }), images, signal, plan, before, credits, onText, onProgress, onStopped, files, stopping, approve, onSteerReady })
          .then(turn => {
            if (turn.ok && files.suggest === true && typeof onSuggestion === 'function' && !link.closed) {
              stopping.predicting = predictNext(link, threadId).then(next => { if (next) { try { onSuggestion(next) } catch {} } }).catch(() => {})
            }
            return turn.ok
              ? { ...reply, model: selection.model, effort: selection.effort, text: turn.text, route: { ...turn.route, ...memoryRoute }, activity: turn.activity,
                selectionEvidence: { model: 'session', effort: 'session' } }
              : { ...reply, stopped: turn.reason, route: { ...turn.route, ...memoryRoute }, activity: turn.activity }
          })
      },
    }
  }

  // One prediction: fork, ask, read the answer, let the fork go. Any request the fork makes is refused (no handler
  // is set), a failure or thirty seconds without an answer gives nothing.
  async function predictNext(link, threadId) {
    const fork = await link.call('thread/fork', { threadId, experimentalPredictionMode: true, ephemeral: true, excludeTurns: true })
    const forkId = fork?.thread?.id
    if (typeof forkId !== 'string' || !forkId || forkId === threadId) return null
    let text = ''
    const answered = new Promise(resolve => {
      const timer = setTimeout(() => { off(); resolve(null) }, predictTimeoutMs)
      timer.unref?.()
      const off = link.listen((method, params) => {
        if (method === 'transport/closed') { clearTimeout(timer); off(); return resolve(null) }
        if (params.threadId !== forkId) return
        if (method === 'server/request') { clearTimeout(timer); off(); return resolve(null) }
        if (method === 'item/completed' && params.item?.type === 'agentMessage' && typeof params.item.text === 'string') text = params.item.text
        if (method === 'turn/completed') { clearTimeout(timer); off(); resolve(params.turn?.status === 'completed' ? text : null) }
      })
    })
    try { await link.call('turn/start', { threadId: forkId, effort: 'low', outputSchema: predictionShape, input: [{ type: 'text', text: predictionPrompt, text_elements: [] }] }) }
    catch { return null }
    const raw = await answered
    link.call('thread/unsubscribe', { threadId: forkId }).catch(() => {})
    if (!raw) return null
    let next = null
    try { next = JSON.parse(/\{[\s\S]*\}/.exec(raw)?.[0] ?? '')?.next } catch {}
    return typeof next === 'string' && next.trim() ? next.trim().replace(/\s+/g, ' ').slice(0, 500) : null
  }

  function runTurn({ link, threadId, selection, prompt, images = [], signal, plan, before, credits, onText, onProgress, onStopped, files = { level: 'text' }, stopping = {},
    approve, onSteerReady }) {
    const folders = files.folders?.length ? files.folders : files.workspace ? [files.workspace] : []
    const insideRoom = path => folders.some(folder => inside(path, folder))
    let context = null
    // What this turn's model calls used, added up from Codex's report after each call (cached input is counted apart).
    const spent = { calls: 0, input: 0, cached: 0, output: 0, reasoning: 0 }
    return new Promise(resolve => {
      let turnId = null, answer = null, settled = false, liveItem = null, liveText = ''
      const activity = []
      const pending = new Map()
      // Given up after turnTimeoutMs without anything from Codex about this thread, or after turnLimitMs in all.
      const dog = createWatchdog({ idleMs: turnTimeoutMs, maxMs: turnLimitMs, expire: reason => finish(reason) })
      // Approval requests: Yan decides at the ask level; anything outside the folder, any network request,
      // and every request at the other levels is declined here. Waiting on Yan does not count against the timeout.
      const decide = async (summary, kind) => {
        if (typeof approve !== 'function') { activity.push('自动拒绝：' + summary); return 'decline' }
        dog.pause()
        let ok = false
        try { ok = await approve({ kind, summary }) === true } catch { ok = false }
        if (!settled) dog.start()
        activity.push((ok ? '已允许：' : '已拒绝：') + summary)
        return ok ? 'accept' : 'decline'
      }
      link.onRequest = (method, params) => {
        // At the read and write levels no approval should ever be asked for: the request is refused and the turn stops.
        if (settled || params.threadId !== threadId || !['ask', 'text'].includes(files.level)) return null
        if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) return null
        if (files.level === 'text') {
          activity.push(('已拒绝（只回文字）：' + (method.includes('fileChange') ? '修改 ' + ((pending.get(params.itemId) ?? []).join('、') || '文件')
            : '运行 ' + String(params.command ?? ''))).slice(0, 300))
          return Promise.resolve({ decision: 'decline' })
        }
        return answerRequest(method, params)
      }
      const answerRequest = async (method, params) => {
        if (method === 'item/commandExecution/requestApproval') {
          const summary = ('运行 ' + String(params.command ?? '')).slice(0, 300)
          if (params.networkApprovalContext || (params.cwd && !insideRoom(params.cwd) && !inside(params.cwd, project))) { activity.push('自动拒绝：' + summary); return { decision: 'decline' } }
          return { decision: await decide(summary, 'command') }
        }
        if (method === 'item/fileChange/requestApproval') {
          const paths = pending.get(params.itemId) ?? []
          const summary = ('修改 ' + (paths.join('、') || '文件')).slice(0, 300)
          if ((params.grantRoot && !insideRoom(params.grantRoot)) || paths.some(path => !insideRoom(path))) {
            activity.push('自动拒绝：' + summary)
            return { decision: 'decline' }
          }
          return { decision: await decide(summary, 'edit') }
        }
        return null
      }
      const allowed = allowedItems(files.level, files.web === true)
      const early = []
      const finish = async reason => {
        if (settled) return
        settled = true
        dog.stop()
        unlisten()
        link.onRequest = null
        signal?.removeEventListener('abort', cancel)
        let after = null
        if (!reason) { try { after = limitsOf(await link.call('account/rateLimits/read', {})) } catch {} }
        const route = { ...routeOf(plan, before, after, { useCredits: credits }), ...(context ?? {}),
          ...(spent.calls ? { tokensInput: spent.input, tokensOutput: spent.output, tokensThinking: spent.reasoning, tokensCacheRead: spent.cached, modelCalls: spent.calls,
            tokensText: ('输入 ' + spent.input + ' · 输出 ' + spent.output + ' · 思考 ' + spent.reasoning + ' · 缓存 ' + spent.cached).slice(0, 80) } : {}) }
        if (!reason && route.creditsBalanceChanged === true && !credits) reason = 'credits 余额在本轮前后发生了变化'
        resolve(reason ? { ok: false, reason, route, activity } : { ok: true, text: answer, route, activity })
      }
      // Ask Codex to stop the turn; its turn/completed with status "interrupted" is the confirmation.
      const cancel = () => {
        const turn = turnId
        finish('本机已取消，远端结果未知')
        if (!turn || link.closed) return onStopped?.(false)
        let confirmed = false
        const watch = link.listen((method, params) => {
          if (method === 'turn/completed' && params.turn?.id === turn && params.turn.status === 'interrupted') confirmed = true
        })
        stopping.done = link.call('turn/interrupt', { threadId, turnId: turn }).catch(() => {})
          .then(() => new Promise(resolve => setTimeout(resolve, 1500)))
          .then(() => { watch(); onStopped?.(confirmed) })
      }
      dog.start()
      const handle = (method, params) => {
        if (method === 'transport/closed') return finish('与官方 Codex CLI 的连接中断，远端结果未知')
        if (method === 'server/request') return finish('官方 CLI 请求审批或工具调用（' + params.method + '），已拒绝')
        if (params.threadId !== threadId) return
        dog.touch()
        // How full the thread's context is, as Codex reports it after each model call.
        if (method === 'thread/tokenUsage/updated') {
          // One that arrives before the turn's id is known is looked at again once it is.
          if (!turnId && !settled) { if (early.length < 500) early.push([method, params]); return }
          const usage = params.tokenUsage
          const used = usage?.last?.totalTokens ?? usage?.total?.totalTokens
          if (Number.isFinite(used)) context = { contextUsed: used, ...(Number.isFinite(usage.modelContextWindow) ? { contextWindow: usage.modelContextWindow } : {}) }
          const last = usage?.last
          if (!settled && turnId && (params.turnId === undefined || params.turnId === turnId) && last && Number.isFinite(last.inputTokens)) {
            const cached = Number.isFinite(last.cachedInputTokens) ? last.cachedInputTokens : 0
            spent.calls++
            spent.input += Math.max(0, last.inputTokens - cached)
            spent.cached += cached
            spent.output += Number.isFinite(last.outputTokens) ? last.outputTokens : 0
            spent.reasoning += Number.isFinite(last.reasoningOutputTokens) ? last.reasoningOutputTokens : 0
          }
          return
        }
        // Remember which files each change touches, so an approval request for it can name them.
        if (params.item?.type === 'fileChange' && typeof params.item.id === 'string' && Array.isArray(params.item.changes)) {
          pending.set(params.item.id, params.item.changes.map(change => String(change?.path ?? '')))
        }
        if (!turnId) { if (early.length < 500) early.push([method, params]); return }
        if ((method === 'turn/completed' ? params.turn?.id : params.turnId) !== turnId) return
        if (method === 'model/rerouted') return finish('本轮被改派到其它型号（' + String(params.toModel) + '）')
        if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
          if (params.itemId !== liveItem) { liveItem = params.itemId; liveText = '' }
          liveText += params.delta
          onText?.(liveText)
          return
        }
        if (method === 'error' && !params.willRetry) return finish('官方 CLI 报告本轮出错')
        const item = params.item
        if ((method === 'item/started' || method === 'item/completed') && pacerReport(item)) {
          if (method === 'item/completed') {
            activity.push('报告进度（Pacer）' + (Number.isFinite(item.arguments?.percent) ? ' ' + item.arguments.percent + '%' : ''))
            if (Number.isFinite(item.arguments?.percent)) { try { onProgress?.(item.arguments.percent) } catch {} }
          }
          return
        }
        if ((method === 'item/started' || method === 'item/completed') && toolItems.includes(item?.type)) {
          // Text only: commands and file changes go through an approval request that is declined, so they may
          // start but must end declined; one that actually ran voids the reply.
          if (files.level === 'text' && ['commandExecution', 'fileChange'].includes(item.type)) {
            if (method === 'item/completed' && item.status !== 'declined') return finish('只回文字的席位执行了工具（' + item.type + '）')
            return
          }
          if (!allowed.includes(item.type)) return finish('回复过程中出现了这一席不允许的工具调用（' + item.type + '）')
          if (item.type === 'webSearch') {
            if (method === 'item/completed') activity.push(('搜索网页：' + String(item.query ?? item.action?.query ?? item.action?.url ?? '')).slice(0, 300))
          } else if (item.type === 'fileChange') {
            const changes = Array.isArray(item.changes) ? item.changes : []
            if (changes.some(change => !insideRoom(change?.path))) return finish('Codex 试图改动工作文件夹以外的文件')
            if (files.level === 'read' && method === 'item/completed' && item.status === 'completed') return finish('只读的席位改动了文件')
            if (method === 'item/completed') for (const change of changes) {
              activity.push((changeVerb(change.kind) + ' ' + change.path + (item.status === 'completed' ? '' : '（' + item.status + '）')).slice(0, 300))
            }
          } else if (method === 'item/completed') {
            activity.push(('运行 ' + String(item.command ?? '') + (Number.isInteger(item.exitCode) ? '（退出码 ' + item.exitCode + '）' : '') +
              (item.status === 'declined' ? '（被拒绝）' : '')).slice(0, 300))
          }
        }
        if (method === 'item/completed' && params.item?.type === 'agentMessage' && typeof params.item.text === 'string') {
          if (params.item.phase === 'final_answer' || (params.item.phase == null && answer === null)) answer = params.item.text
          // Codex marks where a reply drew on the desktop memory; only how much is noted, not what.
          const cited = params.item.memoryCitation?.entries
          if (Array.isArray(cited) && cited.length) activity.push('参考了桌面端记忆 ' + cited.length + ' 处')
        }
        if (method === 'turn/completed') {
          if (params.turn?.status !== 'completed' || params.turn.error) return finish('官方 CLI 报告本轮未成功')
          return finish(answer?.trim() ? null : '本轮结束但没有正文')
        }
      }
      const unlisten = link.listen(handle)
      if (signal?.aborted) return cancel()
      signal?.addEventListener('abort', cancel, { once: true })
      link.call('turn/start', { threadId, model: selection.model, effort: selection.effort, approvalPolicy: policyFor(files.level),
        ...(files.level === 'text' ? { sandboxPolicy: { type: 'readOnly', networkAccess: false } } : { permissions: seatProfile }),
        input: [{ type: 'text', text: prompt, text_elements: [] }, ...images.map(path => ({ type: 'localImage', path }))] })
        .then(reply => {
          if (typeof reply?.turn?.id !== 'string') return finish('官方 CLI 没有返回轮次编号，远端结果未知')
          turnId = reply.turn.id
          for (const [method, params] of early.splice(0)) handle(method, params)
          // Steering adds Yan's words to the running turn (the official turn/steer); the turn goes on.
          onSteerReady?.(async text => {
            if (settled || typeof text !== 'string' || !text.trim()) return false
            try {
              await link.call('turn/steer', { threadId, expectedTurnId: turnId,
                input: [{ type: 'text', text: '（Yan 在你回复途中补充，请据此继续或调整）\n' + text, text_elements: [] }] })
              activity.push(('Yan 中途补充：' + text).slice(0, 300))
              return true
            } catch { return false }
          })
        }, () => finish('官方 CLI 没有确认收到本轮消息，远端结果未知'))
    })
  }
  // The model list this ChatGPT login offers, read from the official app-server. No thread is created.
  async function catalog({ signal } = {}) {
    if (offline()) return null
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const child = spawnFn(binary, argumentsFor('text'), { cwd, shell: false, stdio: ['pipe', 'pipe', 'ignore'], env: cleanEnvironment() })
    const link = connect(child, rpcTimeoutMs)
    signal?.addEventListener('abort', () => link.close(), { once: true })
    try {
      await link.call('initialize', { clientInfo: { name: 'ai_room', title: 'AI Room', version: '1' }, capabilities: { experimentalApi: false } })
      link.notify('initialized')
      const items = []
      let cursor
      for (let page = 0; page < 20; page++) {
        const list = await link.call('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) })
        for (const entry of Array.isArray(list?.data) ? list.data : []) {
          const efforts = Array.isArray(entry?.supportedReasoningEfforts) ? entry.supportedReasoningEfforts.map(row => row?.reasoningEffort).filter(explicit) : []
          if (!explicit(entry?.model) || !efforts.length) continue
          items.push({ model: entry.model, label: typeof entry.displayName === 'string' ? entry.displayName : entry.model, efforts,
            ...(efforts.includes(entry.defaultReasoningEffort) ? { defaultEffort: entry.defaultReasoningEffort } : {}) })
        }
        cursor = list?.nextCursor
        if (typeof cursor !== 'string' || !cursor) break
      }
      return items
    } finally { link.close() }
  }
  return { inspect, probe, catalog }
}

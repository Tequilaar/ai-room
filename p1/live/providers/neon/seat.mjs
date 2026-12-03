// Neon seat: one real turn through the official Antigravity CLI (agy) in its stream-json mode, using
// the Google login already on this Mac. The child gets a whitelisted environment and the per-session
// setting useG1Credits, so whether AI Credits may be used after the plan quota runs out is decided
// here and not by whatever the interactive CLI was last set to. agy reports the conversation and the
// model before it has read any message; nothing is sent unless that model equals the manual choice.
import { execFile, spawn } from 'node:child_process'
import { appendFileSync, constants } from 'node:fs'
import { access, copyFile, lstat, mkdir, mkdtemp, readdir, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { basename, isAbsolute, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compose } from '../prompt.mjs'
import { seatDirectory as seatFolderOf } from '../../paths.mjs'
import { createWatchdog, turnIdleMs, turnMaxMs } from '../watchdog.mjs'

export const defaultBinary = () => join(userInfo().homedir, '.local', 'bin', 'agy')
// The seat's own folder, beside the room ledgers (see paths.mjs).
const seatDirectory = seatFolderOf('neon')
export const efforts = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])
// agy model IDs carry the reasoning tier (gemini-4-neon-high). The two halves of a choice must agree.
export const validSelection = selection => typeof selection?.model === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(selection.model) &&
  efforts.includes(selection?.effort) && selection.model.endsWith('-' + selection.effort)
// agy loads every plugin under ~/.gemini/config/plugins (agy 1.5.21 ignores workspace exclusion lists).
// The seat therefore runs agy with a private home under its own folder. Only ~/Library is linked back,
// because that is where macOS keeps the sign-in; nothing is copied. agy's history and settings for this
// seat stay in the private home, and no global plugin, MCP server or hook is found there. The private home
// holds one hook file of the room's own (see hookConfig), which agy reads from ~/.gemini/config/hooks.json.
export function cleanEnvironment(home = userInfo().homedir, hookSocket) {
  const account = userInfo()
  return { HOME: home, USER: account.username, LOGNAME: account.username, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8',
    ...(hookSocket ? { AIROOM_NEON_HOOK: hookSocket } : {}) }
}
// Before every tool step agy asks the seat (PreToolUse), before every model call it asks for words to add
// (PreInvocation), and when the reply is about to end it asks whether to go on (Stop: words Yan added that no
// model call picked up are handed over then, and the reply continues in the same turn). The hook script forwards
// all three over a local socket; when the seat is not listening, tool steps are denied. Waiting for Yan's
// approval is allowed up to eleven minutes.
const hookScript = fileURLToPath(new URL('./hook.mjs', import.meta.url))
const quote = value => "'" + String(value).replace(/'/g, "'\\''") + "'"
export const hookConfig = (node = process.execPath) => JSON.stringify({ 'airoom-seat': {
  PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: quote(node) + ' ' + quote(hookScript) + ' tool', timeout: 660 }] }],
  PreInvocation: [{ type: 'command', command: quote(node) + ' ' + quote(hookScript) + ' invocation', timeout: 15 }],
  Stop: [{ type: 'command', command: quote(node) + ' ' + quote(hookScript) + ' stop', timeout: 15 }],
} }, null, 1) + '\n'
// The one global plugin let into the private home: Pacer, so Pacer Plus can follow this seat's runs.
export const allowedPlugins = Object.freeze(['codex-pacer'])
async function linkOnce(target, link) {
  try {
    if ((await lstat(link)).isSymbolicLink() && await readlink(link) === target) return
    throw Object.assign(new Error('基米氖席的私有目录里有意外的项目，请检查 ' + link), { code: 'UNEXPECTED' })
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  await symlink(target, link)
}
export async function preparePrivateHome(seatFolder, plugins = allowedPlugins) {
  const home = join(seatFolder, 'home')
  const real = userInfo().homedir
  const pluginFolder = join(home, '.gemini', 'config', 'plugins')
  await mkdir(pluginFolder, { recursive: true, mode: 0o700 })
  await linkOnce(join(real, 'Library'), join(home, 'Library'))
  // Remove links to plugins that are no longer allowed; never touch anything that is not such a link.
  for (const entry of await readdir(pluginFolder, { withFileTypes: true })) {
    if (entry.isSymbolicLink() && !plugins.includes(entry.name)) await unlink(join(pluginFolder, entry.name))
  }
  for (const name of plugins) {
    const source = join(real, '.gemini', 'config', 'plugins', name)
    try { await access(source) } catch { continue }
    await linkOnce(source, join(pluginFolder, name))
  }
  await writeFile(join(home, '.gemini', 'config', 'hooks.json'), hookConfig(), { mode: 0o600 })
  return home
}

// Quota from agy's own reports (`agy -p /usage`, `agy -p /credits`); neither is a model call.
export function quotaFrom(usageReport, creditsReport, model) {
  const group = /^gemini/.test(model) ? /^Gemini/i : /Claude|GPT/i
  const remaining = {}
  for (const line of String(usageReport?.response ?? '').split('\n')) {
    const [name, window, value] = line.split('\t')
    if (!group.test(name ?? '')) continue
    const percent = Number(/^(\d+)%$/.exec(value ?? '')?.[1])
    if (/five hour/i.test(window)) remaining.fiveHour = percent
    else if (/weekly/i.test(window)) remaining.weekly = percent
  }
  // The same report also carries each window as a fraction (0.9538…), which is what a single reply's share is read from.
  const exact = {}
  for (const entry of Array.isArray(usageReport?.command?.data?.groups) ? usageReport.command.data.groups : []) {
    if (!group.test(String(entry?.name ?? ''))) continue
    for (const bucket of Array.isArray(entry.buckets) ? entry.buckets : []) {
      const fraction = bucket?.remaining_fraction
      if (typeof fraction !== 'number' || !(fraction >= 0 && fraction <= 1)) continue
      if (bucket.window === '5h') exact.fiveHour = fraction * 100
      else if (bucket.window === 'weekly') exact.weekly = fraction * 100
    }
  }
  const credits = creditsReport?.command?.data?.remaining_credits
  const parts = [Number.isFinite(remaining.fiveHour) && '5 小时窗口剩余 ' + remaining.fiveHour + '%', Number.isFinite(remaining.weekly) && '每周剩余 ' + remaining.weekly + '%',
    Number.isFinite(credits) && 'AI Credits ' + credits].filter(Boolean)
  return { quota: parts.length ? parts.join('，') : null, fiveHour: remaining.fiveHour ?? null, weekly: remaining.weekly ?? null,
    credits: Number.isFinite(credits) ? credits : null,
    fiveHourExact: exact.fiveHour ?? remaining.fiveHour ?? null, weeklyExact: exact.weekly ?? remaining.weekly ?? null }
}
// What one reply took from a window, in percentage points to two decimals. A window that refilled in between
// (the second reading is higher) gives no figure.
export function spentBetween(before, after) {
  if (!Number.isFinite(before) || !Number.isFinite(after) || after > before) return null
  return Math.round((before - after) * 100) / 100
}
// With file access the room's folder is added to agy's workspace; edits are accepted only at the write level.
export const launchArguments = ({ selection, useCredits = false, conversationId, access = { level: 'text' } }) => ['--input-format', 'stream-json', '--output-format', 'stream-json',
  '--model', selection.model, '--effort', selection.effort, '--sandbox', '--disable-slash-commands',
  ...(conversationId ? ['--conversation', conversationId] : []),
  ...(access.level !== 'text' && access.workspace ? [...(access.folders?.length ? access.folders : [access.workspace]).flatMap(folder => ['--add-dir', folder]),
    ...(['write', 'ask'].includes(access.level) ? ['--mode', 'accept-edits'] : [])] : []),
  '--settings', JSON.stringify({ useG1Credits: useCredits === true,
    // At the ask level agy's own check would refuse every command; the PreToolUse hook (Yan's approval) is the gate.
    // With the web switch on, agy's own search and page-reading tools are allowed; the hook still decides each call.
    permissions: { allow: [...pacerAllow, ...(access.level === 'ask' && access.workspace ? ['command(*)'] : []), ...(access.web ? ['read_url(*)'] : [])] } })]
// Headless agy denies, before running it, any tool that needs a permission not allowed here; the private
// home has no allow-rules of its own. Only Pacer's progress report is allowed.
const pacerAllow = Object.freeze(['mcp(codex-pacer_pacer_progress/report_progress)'])
// One text block per message: agy refuses anything else ("must contain exactly 1 text content block"), so the
// message is text only. Pictures and PDFs reach Neon through agy's own view_file tool instead (see showable).
export const userMessage = text => JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n'

const blocked = (code, reason, facts = {}) => ({ provider: 'neon', state: 'blocked', code, reason, facts })
// system_message is the zero-length note agy inserts after the user's message when it continues a conversation.
const plainSteps = ['user_input', 'agent_response', 'finish', 'system_message']
// A model request that failed on Google's side (no capacity for the model, a network error) is a system step of
// its own, "error_message"; agy then tries the request again by itself, and nothing has run. This is what the
// room is told about it: the error in a few words, without anything from the conversation.
export function agyErrorText(body) {
  const raw = [body?.error, body?.error_message, body?.message, body?.text, body?.text_delta].find(value => typeof value === 'string' && value.trim()) ?? ''
  const busy = raw.match(/No capacity available for model ([\w.-]+)/i)
  if (busy) return 'Google 服务端暂时没有 ' + busy[1] + ' 的容量（503）'
  const status = raw.match(/HTTP (\d{3})/)
  return ('服务端返回错误' + (status ? '（' + status[1] + '）' : '') + (raw ? '：' + raw.replace(/^API error \(attempt \d+\):\s*/i, '').replace(/\s+/g, ' ') : '')).slice(0, 160)
}
// agy reports each tool as a step of type "tool". Only file tools are let through, and only inside the room's folder.
const readTools = ['read_file', 'view_file', 'view_file_outline', 'list_dir', 'list_directory', 'find_by_name', 'grep_search', 'search_files']
const writeTools = ['write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'edit_file', 'create_file']
// The tools agy opens a picture or a PDF with; the model then sees the file itself, not a description of it.
const viewTools = ['view_file', 'read_file']
// agy's own web tools, let through only for a seat whose web switch is on. Its browser tools are never allowed.
export const webTools = ['search_web', 'read_url_content']
const toolsFor = level => level === 'read' ? readTools : level === 'write' ? [...readTools, ...writeTools]
  : level === 'ask' ? [...readTools, ...writeTools, 'run_command'] : []
const verbFor = name => writeTools.includes(name) ? '写入' : name === 'read_file' || name === 'view_file' || name === 'view_file_outline' ? '读取' : '查看'
// agy sends tool_info as a JSON string for file tools and as an object for MCP calls.
function toolInfo(info) {
  if (info && typeof info === 'object') return info
  try { return JSON.parse(info) } catch { return null }
}
function toolPaths(info) {
  const parsed = toolInfo(info)
  if (!parsed) return null
  const paths = []
  for (const [key, value] of Object.entries(parsed?.parameters ?? {})) {
    if (typeof value === 'string' && /path|file|dir|directory|uri/i.test(key)) paths.push(value.replace(/^file:\/\//, ''))
  }
  return paths
}
// Paths are normalised first, so "folder/../elsewhere" does not count as inside.
// The one MCP call let through: the user's own Pacer progress report, which agy loads from its codex-pacer plugin.
function pacerReport(body) {
  if (body.tool_name !== 'call_mcp_tool') return false
  const parameters = toolInfo(body.tool_info)?.parameters ?? {}
  return parameters.ToolName === 'report_progress' && /pacer/i.test(String(parameters.ServerName ?? ''))
}
const within = (path, folder) => {
  if (!isAbsolute(path)) return false
  const target = normalize(path), base = normalize(folder).replace(/\/+$/, '')
  return target === base || target.startsWith(base + '/')
}

// Global agy plugins (for example codex-pacer, with a rule and an MCP server) still load in this seat:
// agy 1.5.21 ignores a workspace exclusion list and has no setting to turn plugins off for one session.
// Any plugin or MCP tool call therefore voids the reply (see runTurn).

function open(child) {
  const listeners = new Set()
  let buffer = '', closed = false
  const emit = event => { for (const listener of listeners) listener(event) }
  const fail = () => { if (!closed) { closed = true; emit({ event: 'transport/closed' }) } }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim()
      buffer = buffer.slice(end + 1)
      if (!line) continue
      try { emit(JSON.parse(line)) } catch { emit({ event: 'unreadable' }) }
    }
  })
  child.stdin.on('error', fail)
  child.once('error', fail)
  child.once('close', fail)
  return {
    listen(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    write: text => { if (!closed) child.stdin.write(text) },
    get closed() { return closed },
    close() {
      closed = true
      if (child.exitCode !== null || child.signalCode !== null) return
      child.stdin.end()
      const fallback = setTimeout(() => child.kill('SIGKILL'), 1500)
      child.once('close', () => clearTimeout(fallback))
      child.kill('SIGTERM')
    },
  }
}

export function createNeonSeat({ binary = defaultBinary(), spawnFn = spawn, cwd = seatDirectory, startTimeoutMs = 30000,
  turnTimeoutMs = turnIdleMs, turnMaxMs: turnLimitMs = turnMaxMs, offline = () => process.env.AIROOM_OFFLINE === '1', privateHome = true, settleMs = 2500 } = {}) {
  // Which agy answers (`agy --version`, read once; not a model call), so a reply refused right after an update can be told apart.
  let versionRead = null
  const clientVersion = () => versionRead ??= new Promise(resolve => execFile(binary, ['--version'], { timeout: 5000, env: cleanEnvironment() },
    (failure, stdout) => resolve(failure ? null : /^\s*(\d+\.\d+[\w.+-]*)\s*$/.exec(String(stdout))?.[1]?.slice(0, 40) ?? null)))

  const report = (home, command, signal) => new Promise(resolve => execFile(binary, ['-p', command, '--output-format', 'json'],
    { cwd, env: cleanEnvironment(home), timeout: 30000, maxBuffer: 256 * 1024, signal }, (error, out) => {
      try { resolve(error ? null : JSON.parse(out)) } catch { resolve(null) }
    }))
  async function readQuota(home, model, signal) {
    const [usage, credits] = await Promise.all([report(home, '/usage', signal), report(home, '/credits', signal)])
    return quotaFrom(usage, credits, model)
  }

  // The seat's end of the hook channel: one local socket per agy process. The running turn sets the handlers.
  async function openGate() {
    const folder = await mkdtemp(join(tmpdir(), 'airoom-neon-'))
    const path = join(folder, 'hook.sock')
    const gate = { tool: async () => ({ decision: 'deny', reason: '现在没有正在进行的一轮。' }), invocation: async () => ({}), stop: async () => ({}) }
    const server = createServer(socket => {
      let buffer = ''
      socket.setEncoding('utf8')
      socket.on('error', () => {})
      socket.on('data', chunk => {
        buffer += chunk
        const end = buffer.indexOf('\n')
        if (end < 0) return
        let message = null
        try { message = JSON.parse(buffer.slice(0, end)) } catch {}
        const kind = ['invocation', 'stop'].includes(message?.kind) ? message.kind : 'tool'
        Promise.resolve().then(() => gate[kind](message?.payload ?? {})).catch(() => null)
          .then(answer => socket.end(JSON.stringify(answer ?? (kind === 'tool' ? { decision: 'deny' } : {})) + '\n'))
      })
    })
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve) })
    return { path, gate, close: () => { server.close(); rm(folder, { recursive: true, force: true }).catch(() => {}) } }
  }

  async function inspect({ selection } = {}) {
    if (!validSelection(selection)) {
      return blocked('selection_required', '请为基米氖选择完整型号和档位，两者要一致（如 gemini-4-neon-high 配 high）。')
    }
    try { await access(binary, constants.X_OK) } catch { return blocked('cli_unavailable', '没有找到官方 agy CLI。') }
    if (offline()) return blocked('offline', '本次运行关闭了真实发送。')
    return { provider: 'neon', state: 'ready', code: 'ready', reason: '官方 CLI · 本机 Google 登录', facts: { loginChecked: false } }
  }

  // agy's own cleanup, in the seat's private home only (none of Yan's own Antigravity history is there).
  const agyClean = (home, args) => new Promise(resolve => execFile(binary, ['conversations', 'clean', ...args, '--yes'],
    { cwd, timeout: 60000, env: cleanEnvironment(home) }, failure => resolve(!failure)))
  const forget = (home, ids) => ids.every(id => /^[0-9a-f-]{8,64}$/i.test(String(id))) ? agyClean(home, ids) : Promise.resolve(false)
  // Once per run of AI Room: conversations untouched for thirty days go (the ten newest always stay; a room whose
  // conversation went simply starts a new one), and agy's own log files older than fourteen days.
  let tidied = null
  const tidy = home => tidied ??= (async () => {
    await agyClean(home, ['--older-than', '30d', '--keep-recent', '10'])
    const logs = join(home, '.gemini', 'antigravity-cli', 'log')
    const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000
    for (const name of await readdir(logs).catch(() => [])) {
      if (!/^cli-[\d_]+\.log$/.test(name)) continue
      const path = join(logs, name)
      try { const stat = await lstat(path); if (stat.isFile() && stat.mtimeMs < cutoff) await unlink(path) } catch {}
    }
  })().catch(() => {})

  // Called when the seat is addressed. Starts agy and waits for its start-up report; no message is written yet.
  async function probe({ selection, signal, allowCredits, resumeSessionId, access = { level: 'text' } } = {}) {
    const report = await inspect({ selection })
    if (report.state !== 'ready') return report
    const credits = allowCredits === true
    const files = { ...(access.level !== 'text' && access.workspace
      ? { level: access.level, workspace: access.workspace, folders: access.folders?.length ? [...access.folders] : [access.workspace] } : { level: 'text' }),
      ...(access.web === true ? { web: true } : {}), ...(access.oneOff === true ? { oneOff: true } : {}) }
    let link, home, hooks = null, reading = { quota: null }
    const stopAll = () => { link?.close(); hooks?.close() }
    // Starts agy and waits for its start-up report. Nothing has been written to it at this point.
    const start = async conversation => {
      const child = spawnFn(binary, launchArguments({ selection, useCredits: credits, conversationId: conversation, access: files }),
        { cwd, shell: false, stdio: ['pipe', 'pipe', 'ignore'], env: cleanEnvironment(home, hooks?.path) })
      link = open(child)
      signal?.addEventListener('abort', () => link.close(), { once: true })
      return new Promise(resolve => {
        const timer = setTimeout(() => done(null), startTimeoutMs)
        const done = value => { clearTimeout(timer); unlisten(); resolve(value) }
        const unlisten = link.listen(frame => {
          if (frame.event === 'init') done(frame)
          else done(null)
        })
      })
    }
    try {
      await mkdir(cwd, { recursive: true, mode: 0o700 })
      home = privateHome ? await preparePrivateHome(cwd) : userInfo().homedir
      if (privateHome) setTimeout(() => tidy(home), 30000).unref?.()
      reading = await readQuota(home, selection.model, signal)
      hooks = await openGate()
      if (reading.fiveHour === 0 || reading.weekly === 0) {
        if (!credits) { hooks.close(); return blocked('neon_quota_empty', '基米氖的订阅额度已用完（' + reading.quota + '），这一席不使用 credits，未发送。', { quota: reading.quota }) }
        if (!reading.credits) { hooks.close(); return blocked('neon_quota_empty', '基米氖的订阅额度已用完，也没有可用的 AI Credits，未发送。', { quota: reading.quota }) }
      }
      if (signal?.aborted) { hooks.close(); return blocked('probe_cancelled', '已中止本机基米氖检查。') }
      // Continue the seat's previous conversation when agy still has it; otherwise open a new one.
      const wanted = typeof resumeSessionId === 'string' && resumeSessionId ? resumeSessionId : null
      let init = wanted ? await start(wanted) : null
      const resumed = init?.conversation_id === wanted && wanted !== null
      if (!resumed) {
        link?.close()
        if (signal?.aborted) { hooks.close(); return blocked('probe_cancelled', '已中止本机基米氖检查。') }
        init = await start(null)
      }
      const conversationId = init?.conversation_id
      if (!init || typeof conversationId !== 'string' || !conversationId) {
        stopAll()
        return blocked(signal?.aborted ? 'probe_cancelled' : 'neon_start_failed',
          signal?.aborted ? '已中止本机基米氖检查。' : '官方 agy 没有给出启动回执（可能未登录，或型号、档位不被接受），未发送。')
      }
      const facts = { loginChecked: true, model: typeof init.init?.model === 'string' ? init.init.model : null,
        permissionMode: typeof init.init?.permission_mode === 'string' ? init.init.permission_mode : null, useCredits: credits, resumed,
        quota: reading.quota,
        access: files.level, web: files.web === true }
      const version = await clientVersion()
      if (version) facts.clientVersion = version
      if (facts.model !== selection.model) {
        stopAll()
        return blocked('neon_selection_mismatch', '官方 agy 启动的型号是 ' + String(facts.model) + '，与手选不符，未发送。', facts)
      }
      return { ...report, facts, dispose: async () => stopAll(),
        authorize: input => authorize(link, conversationId, facts, files, input, { home, reading, gate: hooks.gate, model: selection.model }) }
    } catch {
      stopAll()
      return blocked('neon_start_failed', '没有能启动官方 agy，未发送。')
    }
  }

  async function authorize(link, conversationId, facts, files, { taskId, opId, selection, scope } = {}, extra = {}) {
    if (offline() || !validSelection(selection) || link.closed || selection.model !== facts.model) return null
    let used = false
    return {
      provider: 'neon', taskId, opId, model: selection.model, effort: selection.effort, nativeSessionId: conversationId,
      selectionEvidence: { model: 'session', effort: 'session' }, resumed: facts.resumed,
      execute: async ({ text, handoffs, context, onText, onStopped, onProgress, mentions, askedBy, roles, memory, review, persona, names, approve, onSteerReady, signal,
        attachments = [], plan = false, revised }) => {
        const reply = { taskId, opId, nativeSessionId: conversationId }
        if (used) return { ...reply, stopped: '同一许可不能发送两次' }
        used = true
        const shown = await showable(attachments)
        try {
          const turn = await runTurn({ link, conversationId, prompt: compose({ seat: 'neon', scope, text, handoffs, context, fresh: !facts.resumed, access: files, mentions, askedBy, roles, memory, review, persona, names,
            attachments: shown.listed, plan, revised }), signal, facts, onText, onProgress, files, viewing: shown.paths,
            approve, onSteerReady, onStopped, ...extra })
          return turn.ok
            ? { ...reply, model: selection.model, effort: selection.effort, text: turn.text, route: turn.route, activity: turn.activity,
              selectionEvidence: { model: 'session', effort: 'session' }, ...(turn.steerMissed?.length ? { steerMissed: turn.steerMissed } : {}) }
            : { ...reply, stopped: turn.reason, route: turn.route, activity: turn.activity, ...(turn.steerMissed?.length ? { steerMissed: turn.steerMissed } : {}) }
        } finally { await shown.cleanup() }
      },
    }
  }

  // agy's headless input takes exactly one text block, but its own view_file tool shows the model a picture or a
  // PDF as it is. Each one attached to this turn is copied into a folder of this turn under the seat's working
  // folder (agy's workspace), and the turn lets Neon open exactly those copies, whatever its file access; the
  // folder is removed when the turn ends. Text files go in the text; anything else is named with where it is.
  async function showable(attachments) {
    const plain = item => ({ ...item, image: item.image ? true : undefined, pdf: undefined })
    const picks = attachments.filter(item => (item.image || item.pdf) && typeof item.path === 'string')
    if (!picks.length) return { listed: attachments.map(plain), paths: [], cleanup: async () => {} }
    const inbox = join(cwd, 'inbox')
    await mkdir(inbox, { recursive: true, mode: 0o700 })
    const folder = await mkdtemp(join(inbox, 'turn-'))
    const copies = new Map()
    for (const [index, item] of picks.entries()) {
      const target = join(folder, (index + 1) + '-' + (basename(String(item.name ?? '')).replace(/[\x00-\x1f\x7f]/g, '') || 'file'))
      try { await copyFile(item.path, target); copies.set(item, target) } catch {}
    }
    return {
      listed: attachments.map(item => copies.has(item)
        ? { name: item.name, type: item.type, size: item.size, view: copies.get(item), kind: item.image ? '图片' : 'PDF' } : plain(item)),
      paths: [...copies.values()],
      cleanup: () => rm(folder, { recursive: true, force: true }).catch(() => {}),
    }
  }

  function runTurn({ link, conversationId, prompt, signal, facts, onText, onProgress, files = { level: 'text' }, viewing = [], approve, onSteerReady, onStopped,
    gate, home, reading, model }) {
    const withinRoom = path => (files.folders?.length ? files.folders : files.workspace ? [files.workspace] : []).some(folder => within(path, folder))
    // Opening one of this turn's attached pictures or PDFs (and nothing else) with view_file or read_file.
    const viewsAttachment = (name, paths) => viewTools.includes(name) && paths?.length > 0 &&
      paths.every(path => isAbsolute(path) && viewing.includes(normalize(path)))
    return new Promise(resolve => {
      let settled = false, liveStep = null, liveText = ''
      // The text of each answer step so far. A reply that went on after a Stop hand-over has more than one.
      const said = []
      // The last failed model request agy reported in this turn (see agyErrorText), and how many there were.
      let lastError = null, errors = 0
      let continued = false
      // What each model call of this turn used, as agy reports it when the call's answer step is done. The usage
      // in the final result counts the whole conversation, so a continued conversation would be counted again.
      const calls = []
      const activity = []
      const tools = toolsFor(files.level)
      const refused = new Map()
      const approved = new Map()
      const steers = []
      const route = { login: 'google', useCredits: facts.useCredits, permissionMode: facts.permissionMode, quota: facts.quota, ...(facts.clientVersion ? { clientVersion: facts.clientVersion } : {}) }
      // Given up after turnTimeoutMs without a frame or a hook call from agy, or after turnLimitMs in all.
      const dog = createWatchdog({ idleMs: turnTimeoutMs, maxMs: turnLimitMs, expire: reason => finish(reason) })
      const deny = (name, reason) => {
        refused.set(name, (refused.get(name) ?? 0) + 1)
        activity.push(('已拒绝：' + name + '（' + reason + '）').slice(0, 300))
        return { decision: 'deny', reason }
      }
      // Each tool step is decided before it runs. Text only: nothing but the Pacer report. Read and write:
      // file tools inside the folder. Ask: reads inside the folder; edits and commands inside it go to Yan.
      const decide = async payload => {
        if (settled) return { decision: 'deny', reason: '这一轮已经结束。' }
        dog.touch()
        const name = String(payload?.toolCall?.name ?? '')
        const args = payload?.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {}
        if (name === 'finish') return { decision: 'allow' }
        if (name === 'call_mcp_tool') {
          return args.ToolName === 'report_progress' && /pacer/i.test(String(args.ServerName ?? '')) ? { decision: 'allow' } : deny(name, '只放行 Pacer 的进度上报')
        }
        if (viewsAttachment(name, toolPaths({ parameters: args }))) return { decision: 'allow' }
        if (webTools.includes(name)) return files.web ? { decision: 'allow', permissionOverrides: ['read_url(*)'] } : deny(name, '这一席没有开联网')
        if (files.level === 'text') return deny(name, '这一席只回文字')
        const paths = toolPaths({ parameters: args }) ?? []
        const inside = Boolean(files.workspace) && paths.every(path => withinRoom(path)) &&
          (name !== 'run_command' || !args.Cwd || withinRoom(String(args.Cwd)))
        if (!inside || (paths.length === 0 && name !== 'run_command')) return deny(name, '只能在工作文件夹里操作')
        if (readTools.includes(name)) return { decision: 'allow' }
        if (writeTools.includes(name) && files.level === 'write') return { decision: 'allow' }
        if ((writeTools.includes(name) || name === 'run_command') && files.level === 'ask' && typeof approve === 'function') {
          const summary = (name === 'run_command' ? '运行 ' + String(args.CommandLine ?? '') : verbFor(name) + ' ' + paths.join('、')).slice(0, 300)
          dog.pause()
          let ok = false
          try { ok = await approve({ kind: name === 'run_command' ? 'command' : 'edit', summary }) === true } catch { ok = false }
          if (!settled) dog.start()
          if (!ok) return deny(name, 'Yan 拒绝了这一步')
          activity.push(('已允许：' + summary).slice(0, 300))
          approved.set(name, (approved.get(name) ?? 0) + 1)
          return { decision: 'allow' }
        }
        return deny(name, '这一席不能用这个工具')
      }
      // Words Yan adds while Neon replies go in before its next model call; any not delivered are reported back.
      const invocation = async () => {
        if (settled || !steers.length) return {}
        const texts = steers.splice(0)
        for (const text of texts) activity.push(('Yan 中途补充：' + text).slice(0, 300))
        return { injectSteps: [{ systemMessage: { systemMessage: '（Yan 在你回复途中补充，请据此继续或调整你的回答）\n' + texts.join('\n') } }] }
      }
      // The reply is about to end. Words Yan added that no model call picked up (a reply that is one piece of text
      // has only one call) are handed over now, and agy goes on in the same turn instead of stopping.
      const stopping = async payload => {
        if (settled || !steers.length || payload?.terminationReason !== 'NO_TOOL_CALL') return {}
        const texts = steers.splice(0)
        for (const text of texts) activity.push(('Yan 中途补充（在回复结束前送到）：' + text).slice(0, 300))
        continued = true
        return { decision: 'continue', reason: '（Yan 在你回复途中补充，请接着上面的回答，按这条补充继续或调整）\n' + texts.join('\n') }
      }
      if (gate) { gate.tool = decide; gate.invocation = invocation; gate.stop = stopping }
      onSteerReady?.(async text => {
        if (settled || typeof text !== 'string' || !text.trim()) return false
        steers.push(text)
        return true
      })
      const finish = async (reason, text, usage) => {
        if (settled) return
        settled = true
        dog.stop()
        unlisten()
        signal?.removeEventListener('abort', cancel)
        if (gate) { gate.tool = async () => ({ decision: 'deny', reason: '这一轮已经结束。' }); gate.invocation = async () => ({}); gate.stop = async () => ({}) }
        // What this reply cost: agy's token counts, and the plan windows read again after the reply (no model call).
        const count = value => Number.isFinite(value) && value >= 0 ? value : null
        if (!reason && calls.length) {
          // This turn only: every model call in it added up; the context is what the last call read and wrote.
          const sum = key => calls.reduce((total, call) => total + (count(call[key]) ?? 0), 0)
          const last = calls.at(-1)
          route.tokensInput = sum('input_tokens')
          route.tokensOutput = sum('output_tokens')
          route.tokensThinking = sum('thinking_tokens')
          route.tokensCacheRead = sum('cache_read_tokens')
          route.modelCalls = calls.length
          route.contextUsed = (count(last.input_tokens) ?? 0) + (count(last.cache_read_tokens) ?? 0) + (count(last.output_tokens) ?? 0)
          route.tokensText = ('输入 ' + route.tokensInput + ' · 输出 ' + route.tokensOutput + ' · 思考 ' + route.tokensThinking + ' · 缓存 ' + route.tokensCacheRead).slice(0, 80)
        } else if (!reason && usage && typeof usage === 'object') {
          // An agy that does not report per call: the result's own figures (the whole conversation so far).
          route.tokensInput = count(usage.input_tokens)
          route.tokensOutput = count(usage.output_tokens)
          route.tokensThinking = count(usage.thinking_tokens)
          route.tokensCacheRead = count(usage.cache_read_tokens)
          if (count(usage.input_tokens) !== null) route.contextUsed = usage.input_tokens + (count(usage.cache_read_tokens) ?? 0) + (count(usage.output_tokens) ?? 0)
          route.tokensText = ('输入 ' + (usage.input_tokens ?? '?') + ' · 输出 ' + (usage.output_tokens ?? '?') + ' · 思考 ' + (usage.thinking_tokens ?? 0) +
            ' · 缓存 ' + (usage.cache_read_tokens ?? 0)).slice(0, 80)
        }
        if (!reason && home && reading) {
          try {
            let after = await readQuota(home, model)
            // agy reports each window as a fraction, so one reply's share is read to a hundredth of a percent.
            const between = () => [spentBetween(reading.fiveHourExact, after.fiveHourExact), spentBetween(reading.weeklyExact, after.weeklyExact)]
            let spent = between()
            // The account's figures can trail the reply by a moment: when nothing seems to have been used, look once more.
            if (!spent.some(value => value > 0) && settleMs > 0) {
              await new Promise(done => setTimeout(done, settleMs))
              after = await readQuota(home, model)
              spent = between()
            }
            if (process.env.AIROOM_NEON_TRACE) { try { appendFileSync(process.env.AIROOM_NEON_TRACE, JSON.stringify({ event: 'airoom/quota', before: reading, after }) + '\n') } catch {} }
            // What is left after this reply, as exact as agy gives it.
            if (Number.isFinite(after.fiveHourExact)) route.quotaLeftFiveHour = Math.round(after.fiveHourExact * 100) / 100
            if (Number.isFinite(after.weeklyExact)) route.quotaLeftWeekly = Math.round(after.weeklyExact * 100) / 100
            if (after.quota) route.quota = after.quota
            if (spent.some(value => value !== null)) {
              route.quotaUsedFiveHour = spent[0]
              route.quotaUsedWeekly = spent[1]
              route.quotaUsedText = ('这一条用了 5 小时窗口 ' + (spent[0] ?? '?') + '%、每周 ' + (spent[1] ?? '?') + '%').slice(0, 80)
            }
            // AI Credits taken by this reply: the balance before and after (0 unless credits are allowed and were needed).
            if (Number.isFinite(reading.credits) && Number.isFinite(after.credits)) route.creditsUsed = Math.max(0, Math.round((reading.credits - after.credits) * 100) / 100)
          } catch {}
        }
        const missed = steers.splice(0)
        resolve(reason ? { ok: false, reason, route, activity, steerMissed: missed } : { ok: true, text, route, activity, steerMissed: missed })
        // A one-off ask (routing, a room summary) leaves no conversation behind once agy has let go of it.
        if (files.oneOff === true && home) setTimeout(() => forget(home, [conversationId]), 3000).unref?.()
      }
      // agy has no stop request in this mode; the process is ended. Whether the provider stopped is judged from
      // the plan windows: read again after the stop and once more a while later.
      const cancel = () => {
        finish('本机已取消，远端结果未知')
        if (!onStopped) return
        if (!home) return onStopped(false)
        const later = (ms, work) => { const handle = setTimeout(work, ms); handle.unref?.() }
        later(15000, async () => {
          const first = await readQuota(home, model).catch(() => null)
          later(45000, async () => {
            const second = await readQuota(home, model).catch(() => null)
            if (!first?.quota || !second?.quota) return onStopped(false, ' 的额度读不到，无法判断取消后是否已停止。')
            const same = first.fiveHour === second.fiveHour && first.weekly === second.weekly
            onStopped(same, same ? ' 的额度在取消后一分钟里没有再变化，判断已经停下。' : ' 的额度在取消后还在变化，可能仍在生成。')
          })
        })
      }
      dog.start()
      // AIROOM_NEON_TRACE=<file> records every frame of a turn for debugging.
      const trace = process.env.AIROOM_NEON_TRACE
      const unlisten = link.listen(frame => {
        if (trace) { try { appendFileSync(trace, JSON.stringify(frame) + '\n') } catch {} }
        dog.touch()
        if (frame.event === 'transport/closed') return finish('官方 agy 进程中断，远端结果未知')
        if (frame.event === 'unreadable') return finish('官方 agy 输出了无法识别的内容')
        const body = frame.event === 'step_update' ? frame.step_update : frame.event === 'result' ? frame.result : null
        if (!body) return finish('官方 agy 输出了未知事件（' + String(frame.event) + '）')
        if (body.conversation_id !== conversationId) return finish('回执属于另一个会话')
        if (frame.event === 'step_update') {
          if (body.state === 'DONE' && body.usage && typeof body.usage === 'object' && Number.isFinite(body.usage.input_tokens)) calls.push(body.usage)
          if (body.step_type === 'error_message') {
            // Not a tool and not the end of the turn: agy retries the request itself. A reply that follows is used;
            // a turn that still fails says why (see the result below).
            lastError = agyErrorText(body)
            errors++
            activity.push(('官方 agy：' + lastError + (errors > 1 ? '（第 ' + errors + ' 次）' : '') + '，它会自己重试').slice(0, 300))
            return
          }
          if (body.state === 'ERROR' && body.step_type !== 'tool') return finish('官方 agy 报告本轮出错' + (lastError ? '：' + lastError : ''))
          if (body.step_type === 'tool' && pacerReport(body)) {
            // The percentage goes to the room as well, so programs that cannot see this seat's own folder can show it.
            const percent = toolInfo(body.tool_info)?.parameters?.Arguments?.percent
            const known = Number.isFinite(percent) && percent >= 0 && percent <= 100
            if (body.state === 'DONE') { activity.push('报告进度（Pacer）' + (known ? ' ' + percent + '%' : '')); if (known) { try { onProgress?.(percent) } catch {} } }
            if (body.state === 'ERROR') activity.push('报告进度（Pacer）失败')
            return
          }
          if (body.step_type === 'tool' && viewsAttachment(body.tool_name, toolPaths(body.tool_info))) {
            const names = toolPaths(body.tool_info).map(path => basename(path).replace(/^\d+-/, '')).join('、')
            if (body.state === 'DONE') activity.push(('查看附件 ' + names).slice(0, 300))
            if (body.state === 'ERROR') activity.push(('失败：查看附件 ' + names).slice(0, 300))
            return
          }
          if (body.step_type === 'tool' && files.web && webTools.includes(body.tool_name) && !refused.get(body.tool_name)) {
            const parameters = toolInfo(body.tool_info)?.parameters ?? {}
            const what = body.tool_name === 'search_web' ? '搜索网页：' + String(parameters.query ?? parameters.Query ?? '') : '读取网页：' + String(parameters.Url ?? parameters.url ?? '')
            if (body.state === 'DONE') activity.push(what.slice(0, 300))
            if (body.state === 'ERROR') activity.push(('失败：' + what).slice(0, 300))
            return
          }
          if (body.step_type === 'tool' && tools.includes(body.tool_name) && !refused.get(body.tool_name)) {
            const paths = toolPaths(body.tool_info)
            if (!paths || paths.some(path => !withinRoom(path))) return finish('基米氖试图访问工作文件夹以外的位置（' + body.tool_name + '）')
            const what = body.tool_name === 'run_command' ? '运行 ' + String(toolInfo(body.tool_info)?.parameters?.CommandLine ?? '') : verbFor(body.tool_name) + ' ' + paths.join('、')
            // At the ask level an edit or command that ran must have been approved in this turn.
            if (files.level === 'ask' && body.state === 'DONE' && (writeTools.includes(body.tool_name) || body.tool_name === 'run_command')) {
              if (!approved.get(body.tool_name)) return finish('基米氖未经批准执行了 ' + body.tool_name)
              approved.set(body.tool_name, approved.get(body.tool_name) - 1)
            }
            if (body.state === 'DONE') activity.push(what.slice(0, 300))
            // A file tool that failed (missing file, refused write) is part of the record; the agent may recover.
            if (body.state === 'ERROR') activity.push(('失败：' + what).slice(0, 300))
            return
          }
          if (body.tool_name !== undefined && body.tool_name !== 'finish') {
            // A step the hook refused does not run; only one that actually ran voids the reply.
            if (body.state !== 'DONE') return
            if (refused.get(body.tool_name)) return finish('基米氖被拒绝的工具仍然执行了（' + String(body.tool_name) + '）')
            const detail = JSON.stringify(toolInfo(body.tool_info)?.parameters ?? {}).slice(0, 120)
            return finish('回复过程中出现了这一席不允许的工具调用（' + String(body.tool_name) + (detail ? ' ' + detail : '') + '）')
          }
          if (!plainSteps.includes(body.step_type)) return finish('回复过程中出现了未识别的步骤（' + String(body.step_type) + '），可能是工具调用')
          if (body.step_type === 'agent_response' && typeof body.text_delta === 'string') {
            if (body.step_index !== liveStep) { if (liveText.trim()) said.push(liveText.trim()); liveStep = body.step_index; liveText = '' }
            liveText += body.text_delta
            onText?.([...said, liveText].join('\n\n'))
          }
          return
        }
        if (body.status !== 'SUCCESS' || body.error) {
          const why = lastError ?? (typeof body.error === 'string' && body.error.trim() ? agyErrorText({ error: body.error }) : null)
          return finish('官方 agy 报告本轮未成功' + (why ? '：' + why + (errors > 1 ? '，重试 ' + errors + ' 次都没成功' : '') : ''))
        }
        // Requests agy refused never ran; they are part of the record.
        for (const denied of Array.isArray(body.denied_actions) ? body.denied_actions : []) {
          activity.push(('被拒绝：' + (typeof denied === 'string' ? denied : JSON.stringify(denied))).slice(0, 300))
        }
        // num_turns counts the whole conversation, so it grows when a conversation is continued. A second
        // model call inside one turn only happens around a tool step, which is decided above.
        if (typeof body.response !== 'string' || !body.response.trim()) return finish('本轮结束但没有正文' + (lastError ? '（' + lastError + '）' : ''))
        // A reply that went on after Yan's added words: what was said before them belongs to the reply too.
        const last = body.response.trim()
        const earlier = continued ? said.filter(text => text && !last.includes(text)) : []
        finish(null, [...earlier, last].join('\n\n'), body.usage)
      })
      if (signal?.aborted) return cancel()
      signal?.addEventListener('abort', cancel, { once: true })
      if (link.closed) return finish('官方 agy 进程中断，远端结果未知')
      link.write(userMessage(prompt))
    })
  }
  // The models this Google login offers, as listed by `agy models`. Only IDs that carry their reasoning
  // tier (gemini-4-neon-high) can be chosen, because the seat requires the two halves of a choice to agree.
  async function catalog({ signal } = {}) {
    if (offline()) return null
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const home = privateHome ? await preparePrivateHome(cwd) : userInfo().homedir
    const stdout = await new Promise((resolve, reject) => execFile(binary, ['models'],
      { cwd, env: cleanEnvironment(home), timeout: 30000, maxBuffer: 256 * 1024, signal }, (error, out) => error ? reject(error) : resolve(out)))
    const items = []
    for (const line of String(stdout).split('\n')) {
      const [model, label] = line.split('\t').map(part => part?.trim())
      const tier = efforts.find(effort => model?.endsWith('-' + effort))
      if (!tier || !validSelection({ model, effort: tier })) continue
      items.push({ model, label: label || model, efforts: [tier] })
    }
    return items
  }
  return { inspect, probe, catalog }
}

// Neon seat: one real turn through the official Antigravity CLI (agy) in its stream-json mode, using
// the Google login already on this Mac. The child gets a whitelisted environment and the per-session
// setting useG1Credits, so whether AI Credits may be used after the plan quota runs out is decided
// here and not by whatever the interactive CLI was last set to. agy reports the conversation and the
// model before it has read any message; nothing is sent unless that model equals the manual choice.
import { execFile, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdir, readdir, readlink, symlink, unlink } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compose } from '../prompt.mjs'

export const defaultBinary = () => join(userInfo().homedir, '.local', 'bin', 'agy')
const seatDirectory = fileURLToPath(new URL('../../state/seats/neon/', import.meta.url))
export const efforts = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])
// agy model IDs carry the reasoning tier (gemini-4-neon-high). The two halves of a choice must agree.
export const validSelection = selection => typeof selection?.model === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(selection.model) &&
  efforts.includes(selection?.effort) && selection.model.endsWith('-' + selection.effort)
// agy loads every plugin under ~/.gemini/config/plugins (agy 1.5.21 ignores workspace exclusion lists).
// The seat therefore runs agy with a private home under its own folder. Only ~/Library is linked back,
// because that is where macOS keeps the sign-in; nothing is copied. agy's history and settings for this
// seat stay in the private home, and no global plugin, MCP server or hook is found there.
export function cleanEnvironment(home = userInfo().homedir) {
  const account = userInfo()
  return { HOME: home, USER: account.username, LOGNAME: account.username, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }
}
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
  const credits = creditsReport?.command?.data?.remaining_credits
  const parts = [Number.isFinite(remaining.fiveHour) && '5 小时窗口剩余 ' + remaining.fiveHour + '%', Number.isFinite(remaining.weekly) && '每周剩余 ' + remaining.weekly + '%',
    Number.isFinite(credits) && 'AI Credits ' + credits].filter(Boolean)
  return { quota: parts.length ? parts.join('，') : null, fiveHour: remaining.fiveHour ?? null, weekly: remaining.weekly ?? null,
    credits: Number.isFinite(credits) ? credits : null }
}
// With file access the room's folder is added to agy's workspace; edits are accepted only at the write level.
export const launchArguments = ({ selection, useCredits = false, conversationId, access = { level: 'text' } }) => ['--input-format', 'stream-json', '--output-format', 'stream-json',
  '--model', selection.model, '--effort', selection.effort, '--sandbox', '--disable-slash-commands',
  ...(conversationId ? ['--conversation', conversationId] : []),
  ...(access.level !== 'text' && access.workspace ? ['--add-dir', access.workspace, ...(access.level === 'write' ? ['--mode', 'accept-edits'] : [])] : []),
  '--settings', JSON.stringify({ useG1Credits: useCredits === true, permissions: { allow: pacerAllow } })]
// Headless agy denies, before running it, any tool that needs a permission not allowed here; the private
// home has no allow-rules of its own. Only Pacer's progress report is allowed.
const pacerAllow = Object.freeze(['mcp(codex-pacer_pacer_progress/report_progress)'])
export const userMessage = text => JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n'

const blocked = (code, reason, facts = {}) => ({ provider: 'neon', state: 'blocked', code, reason, facts })
// system_message is the zero-length note agy inserts after the user's message when it continues a conversation.
const plainSteps = ['user_input', 'agent_response', 'finish', 'system_message']
// agy reports each tool as a step of type "tool". Only file tools are let through, and only inside the room's folder.
const readTools = ['read_file', 'view_file', 'view_file_outline', 'list_dir', 'list_directory', 'find_by_name', 'grep_search', 'search_files']
const writeTools = ['write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'edit_file', 'create_file']
const toolsFor = level => level === 'read' ? readTools : level === 'write' ? [...readTools, ...writeTools] : []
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
  turnTimeoutMs = 10 * 60 * 1000, offline = () => process.env.AIROOM_OFFLINE === '1', privateHome = true } = {}) {

  const report = (home, command, signal) => new Promise(resolve => execFile(binary, ['-p', command, '--output-format', 'json'],
    { cwd, env: cleanEnvironment(home), timeout: 30000, maxBuffer: 256 * 1024, signal }, (error, out) => {
      try { resolve(error ? null : JSON.parse(out)) } catch { resolve(null) }
    }))
  async function readQuota(home, model, signal) {
    const [usage, credits] = await Promise.all([report(home, '/usage', signal), report(home, '/credits', signal)])
    return quotaFrom(usage, credits, model)
  }

  async function inspect({ selection } = {}) {
    if (!validSelection(selection)) {
      return blocked('selection_required', '请为基米氖选择完整型号和档位，两者要一致（如 gemini-4-neon-high 配 high）。')
    }
    try { await access(binary, constants.X_OK) } catch { return blocked('cli_unavailable', '没有找到官方 agy CLI。') }
    if (offline()) return blocked('offline', '本次运行关闭了真实发送。')
    return { provider: 'neon', state: 'ready', code: 'ready', reason: '官方 CLI · 本机 Google 登录', facts: { loginChecked: false } }
  }

  // Called when the seat is addressed. Starts agy and waits for its start-up report; no message is written yet.
  async function probe({ selection, signal, allowCredits, resumeSessionId, access = { level: 'text' } } = {}) {
    const report = await inspect({ selection })
    if (report.state !== 'ready') return report
    const credits = allowCredits === true
    const files = access.level !== 'text' && access.workspace ? { level: access.level, workspace: access.workspace } : { level: 'text' }
    let link, home, reading = { quota: null }
    // Starts agy and waits for its start-up report. Nothing has been written to it at this point.
    const start = async conversation => {
      const child = spawnFn(binary, launchArguments({ selection, useCredits: credits, conversationId: conversation, access: files }),
        { cwd, shell: false, stdio: ['pipe', 'pipe', 'ignore'], env: cleanEnvironment(home) })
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
      reading = await readQuota(home, selection.model, signal)
      if (reading.fiveHour === 0 || reading.weekly === 0) {
        if (!credits) return blocked('neon_quota_empty', '基米氖的订阅额度已用完（' + reading.quota + '），这一席不使用 credits，未发送。', { quota: reading.quota })
        if (!reading.credits) return blocked('neon_quota_empty', '基米氖的订阅额度已用完，也没有可用的 AI Credits，未发送。', { quota: reading.quota })
      }
      if (signal?.aborted) return blocked('probe_cancelled', '已中止本机基米氖检查。')
      // Continue the seat's previous conversation when agy still has it; otherwise open a new one.
      const wanted = typeof resumeSessionId === 'string' && resumeSessionId ? resumeSessionId : null
      let init = wanted ? await start(wanted) : null
      const resumed = init?.conversation_id === wanted && wanted !== null
      if (!resumed) {
        link?.close()
        if (signal?.aborted) return blocked('probe_cancelled', '已中止本机基米氖检查。')
        init = await start(null)
      }
      const conversationId = init?.conversation_id
      if (!init || typeof conversationId !== 'string' || !conversationId) {
        link.close()
        return blocked(signal?.aborted ? 'probe_cancelled' : 'neon_start_failed',
          signal?.aborted ? '已中止本机基米氖检查。' : '官方 agy 没有给出启动回执（可能未登录，或型号、档位不被接受），未发送。')
      }
      const facts = { loginChecked: true, model: typeof init.init?.model === 'string' ? init.init.model : null,
        permissionMode: typeof init.init?.permission_mode === 'string' ? init.init.permission_mode : null, useCredits: credits, resumed,
        quota: reading.quota,
        access: files.level }
      if (facts.model !== selection.model) {
        link.close()
        return blocked('neon_selection_mismatch', '官方 agy 启动的型号是 ' + String(facts.model) + '，与手选不符，未发送。', facts)
      }
      return { ...report, facts, dispose: async () => link.close(),
        authorize: input => authorize(link, conversationId, facts, files, input) }
    } catch {
      link?.close()
      return blocked('neon_start_failed', '没有能启动官方 agy，未发送。')
    }
  }

  async function authorize(link, conversationId, facts, files, { taskId, opId, selection, scope } = {}) {
    if (offline() || !validSelection(selection) || link.closed || selection.model !== facts.model) return null
    let used = false
    return {
      provider: 'neon', taskId, opId, model: selection.model, effort: selection.effort, nativeSessionId: conversationId,
      selectionEvidence: { model: 'session', effort: 'session' }, resumed: facts.resumed,
      execute: ({ text, handoffs, context, onText, mentions, askedBy, roles, memory, review, signal }) => {
        const reply = { taskId, opId, nativeSessionId: conversationId }
        if (used) return { ...reply, stopped: '同一许可不能发送两次' }
        used = true
        return runTurn({ link, conversationId, prompt: compose({ seat: 'neon', scope, text, handoffs, context, fresh: !facts.resumed, access: files, mentions, askedBy, roles, memory, review }), signal, facts, onText, files }).then(turn => turn.ok
          ? { ...reply, model: selection.model, effort: selection.effort, text: turn.text, route: turn.route, activity: turn.activity,
            selectionEvidence: { model: 'session', effort: 'session' } }
          : { ...reply, stopped: turn.reason, route: turn.route, activity: turn.activity })
      },
    }
  }

  function runTurn({ link, conversationId, prompt, signal, facts, onText, files = { level: 'text' } }) {
    return new Promise(resolve => {
      let settled = false, liveStep = null, liveText = ''
      const activity = []
      const tools = toolsFor(files.level)
      const route = { login: 'google', useCredits: facts.useCredits, permissionMode: facts.permissionMode, quota: facts.quota }
      const finish = (reason, text) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unlisten()
        signal?.removeEventListener('abort', cancel)
        resolve(reason ? { ok: false, reason, route, activity } : { ok: true, text, route, activity })
      }
      const cancel = () => finish('本机已取消，远端结果未知')
      const timer = setTimeout(() => finish('等待回复超时，远端结果未知'), turnTimeoutMs)
      const unlisten = link.listen(frame => {
        if (frame.event === 'transport/closed') return finish('官方 agy 进程中断，远端结果未知')
        if (frame.event === 'unreadable') return finish('官方 agy 输出了无法识别的内容')
        const body = frame.event === 'step_update' ? frame.step_update : frame.event === 'result' ? frame.result : null
        if (!body) return finish('官方 agy 输出了未知事件（' + String(frame.event) + '）')
        if (body.conversation_id !== conversationId) return finish('回执属于另一个会话')
        if (frame.event === 'step_update') {
          if (body.state === 'ERROR' && body.step_type !== 'tool') return finish('官方 agy 报告本轮出错')
          if (body.step_type === 'tool' && pacerReport(body)) {
            if (body.state === 'DONE') activity.push('报告进度（Pacer）')
            if (body.state === 'ERROR') activity.push('报告进度（Pacer）失败')
            return
          }
          if (body.step_type === 'tool' && tools.includes(body.tool_name)) {
            const paths = toolPaths(body.tool_info)
            if (!paths || paths.some(path => !within(path, files.workspace))) return finish('基米氖试图访问工作文件夹以外的位置（' + body.tool_name + '）')
            if (body.state === 'DONE') activity.push((verbFor(body.tool_name) + ' ' + paths.join('、')).slice(0, 300))
            // A file tool that failed (missing file, refused write) is part of the record; the agent may recover.
            if (body.state === 'ERROR') activity.push(('失败：' + verbFor(body.tool_name) + ' ' + paths.join('、')).slice(0, 300))
            return
          }
          if (body.tool_name !== undefined && body.tool_name !== 'finish') {
            const detail = JSON.stringify(toolInfo(body.tool_info)?.parameters ?? {}).slice(0, 120)
            return finish('回复过程中出现了这一席不允许的工具调用（' + String(body.tool_name) + (detail ? ' ' + detail : '') + '）')
          }
          if (!plainSteps.includes(body.step_type)) return finish('回复过程中出现了未识别的步骤（' + String(body.step_type) + '），可能是工具调用')
          if (body.step_type === 'agent_response' && typeof body.text_delta === 'string') {
            if (body.step_index !== liveStep) { liveStep = body.step_index; liveText = '' }
            liveText += body.text_delta
            onText?.(liveText)
          }
          return
        }
        if (body.status !== 'SUCCESS' || body.error) return finish('官方 agy 报告本轮未成功')
        if (Array.isArray(body.denied_actions) && body.denied_actions.length) {
          // With file access a refused request is part of the record; without it, any tool request voids the reply.
          if (!tools.length) return finish('本轮有被拒绝的操作请求')
          for (const denied of body.denied_actions) activity.push(('被拒绝：' + (typeof denied === 'string' ? denied : JSON.stringify(denied))).slice(0, 300))
        }
        // num_turns counts the whole conversation, so it grows when a conversation is continued. A second
        // model call inside one turn only happens around a tool step, which is already refused above.
        if (typeof body.response !== 'string' || !body.response.trim()) return finish('本轮结束但没有正文')
        finish(null, body.response.trim())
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

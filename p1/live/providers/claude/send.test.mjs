import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeSeat } from './index.mjs'
import { cleanEnvironment, createTurnReader, insideFolder, pacerSetup, pacerTool, permissionSettings, statusArguments, turnArguments, validSelection } from './send.mjs'

// A stand-in for the official CLI 2.1.317 in stream-json mode: control requests first, then one user message.
// The frames follow what the real CLI printed in AI Room's runs. No real IDs.
const model = 'claude-sonnet-5-5'
const selection = { model, effort: 'high' }
const login = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max', email: 'not-kept@example.invalid' }
const argOf = (args, flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined

function fakeCli(changes = {}) {
  const log = { spawns: [], requests: [], messages: [], answers: [], killed: 0 }
  const spawnFn = (binary, args, options) => {
    const child = new EventEmitter()
    const call = { binary, args, options }
    log.spawns.push(call)
    child.stdout = new PassThrough()
    child.stdin = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    const exit = code => { if (child.exitCode !== null) return; child.exitCode = code; child.stdout.end(); setImmediate(() => child.emit('close', code)) }
    child.kill = () => { if (child.exitCode === null) { log.killed++; exit(143) } }
    const send = frame => { if (child.exitCode === null) child.stdout.write(JSON.stringify(frame) + '\n') }
    if (args.includes('auth')) { setImmediate(() => { send(changes.login ?? login); exit(0) }); return child }
    const sessionId = argOf(args, '--resume') ?? argOf(args, '--session-id')
    if (args.includes('--resume') && changes.lostSession) {
      setImmediate(() => { send({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, session_id: sessionId }); exit(1) })
      return child
    }
    const servers = Object.keys(JSON.parse(argOf(args, '--mcp-config') ?? '{}').mcpServers ?? {})
    let buffer = ''
    child.stdin.on('end', () => exit(0))
    child.stdin.on('data', chunk => {
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
        if (message.type === 'control_request') {
          log.requests.push(message.request.subtype)
          const reply = response => send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } })
          const { subtype } = message.request
          if (subtype === 'initialize') reply({ models: changes.models ?? [] })
          else if (subtype === 'get_settings') {
            const settings = JSON.parse(argOf(args, '--settings') ?? '{}')
            reply({ applied: { model: changes.appliedModel ?? argOf(args, '--model'), effort: changes.appliedEffort ?? argOf(args, '--effort') },
              effective: { sandbox: changes.sandbox ?? settings.sandbox ?? {} } })
          } else if (subtype === 'get_usage') {
            reply({ subscription_type: 'max', rate_limits: { five_hour: { utilization: changes.used ?? 27 }, seven_day: { utilization: 22 },
              extra_usage: { is_enabled: changes.extraUsage ?? false } } })
          } else if (subtype === 'interrupt') {
            reply({})
            send({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1, session_id: sessionId })
          }
          continue
        }
        if (message.type === 'control_response') { log.answers.push(message.response); answered?.(); continue }
        log.messages.push(message)
        if (changes.hang) continue
        // Steering: the first message only gets a start and some text, then waits for an interrupt.
        if (changes.holdFirst && log.messages.length === 1) {
          send({ type: 'system', subtype: 'init', session_id: sessionId, model, apiKeySource: 'none', tools: [], mcp_servers: [], fast_mode_state: 'off' })
          send({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '先这样' } } })
          continue
        }
        // Permission prompts come before the reply; each waits for the host's answer.
        const prompts = [...(changes.prompts ?? [])]
        const ask = () => {
          const prompt = prompts.shift()
          if (!prompt) return reply()
          answered = () => { answered = null; ask() }
          send({ type: 'control_request', request_id: 'cli-' + prompts.length, request: { subtype: 'can_use_tool', ...prompt } })
        }
        ask()
        continue
      }
    })
    let answered = null
    const reply = () => {
        const frames = [
          { type: 'system', subtype: 'init', session_id: sessionId, model: changes.initModel ?? model, apiKeySource: changes.apiKeySource ?? 'none', claude_code_version: '9.8.7',
            tools: changes.tools ?? [...(argOf(args, '--tools') ? argOf(args, '--tools').split(',') : []), ...servers.map(name => 'mcp__' + name + '__report_progress')],
            mcp_servers: servers.map(name => ({ name, status: 'connected' })), fast_mode_state: 'off' },
          { type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '收' } } },
          { type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '到' } } },
          { type: 'assistant', session_id: sessionId, parent_tool_use_id: null,
            message: { id: 'msg-1', model: changes.replyModel ?? model, content: changes.content ?? [{ type: 'text', text: '收到' }] } },
          { type: 'rate_limit_event', session_id: sessionId, rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour',
            overageStatus: 'rejected', isUsingOverage: changes.overage ?? false,
            unifiedWindows: { five_hour: { utilization: 0.27, status: 'allowed' }, seven_day: { utilization: 0.22, status: 'allowed' } } } },
          { type: 'result', subtype: 'success', is_error: false, session_id: changes.otherSession ?? sessionId, num_turns: changes.turns ?? 1, result: '收到',
            fast_mode_state: changes.fast ?? 'off', usage: { speed: 'standard', ...(changes.usage ?? {}) }, modelUsage: { [changes.usedModel ?? model]: { provider: changes.provider ?? 'firstParty' } },
            permission_denials: changes.denials ?? [] },
        ]
        for (const frame of frames) send(frame)
        // With --prompt-suggestions the CLI sends its guess at the next user message a moment after the turn.
        if (args.includes('--prompt-suggestions=true') && changes.suggestion !== null) {
          setTimeout(() => send({ type: 'prompt_suggestion', suggestion: changes.suggestion ?? '继续下一步', uuid: 'u-1', session_id: sessionId }), 20)
        }
    }
    return child
  }
  return { log, spawnFn }
}

async function seat(t, double, options = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'airoom-claude-seat-'))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  return createClaudeSeat({ binary: process.execPath, spawnFn: double.spawnFn, cwd, offline: () => false, pacer: null, ...options })
}
async function turn(t, changes = {}, { probe = {}, execute = {} } = {}) {
  const double = fakeCli(changes)
  const claude = await seat(t, double)
  const report = await claude.probe({ selection, ...probe })
  if (report.state !== 'ready') return { double, report }
  const permit = await report.authorize({ taskId: 'T', opId: 'T/claude', selection, scope: 'single' })
  const result = await permit.execute({ text: '测试', handoffs: [], ...execute })
  return { double, report, permit, result }
}

test('launch uses stream-json input, a whitelisted environment, no tools, no MCP and the stated model and effort', () => {
  assert.deepEqual(Object.keys(cleanEnvironment()).sort(), ['CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'DISABLE_AUTOUPDATER', 'HOME', 'LANG', 'LOGNAME', 'PATH', 'USER'])
  assert.equal(cleanEnvironment().CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
  const args = turnArguments({ selection, sessionId: 'S' })
  for (const [flag, value] of [['--tools', ''], ['--model', model], ['--effort', 'high'], ['--session-id', 'S'],
    ['--setting-sources', ''], ['--mcp-config', '{"mcpServers":{}}'], ['--input-format', 'stream-json']]) assert.equal(args[args.indexOf(flag) + 1], value)
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--print', '--include-partial-messages']) assert.ok(args.includes(flag))
  assert.ok(!args.includes('--fallback-model'))
  assert.equal(turnArguments({ selection, sessionId: 'S', resume: true }).includes('--resume'), true)
  assert.deepEqual(statusArguments.slice(-3), ['auth', 'status', '--json'])
})

test('only full model IDs and known effort levels can be selected', () => {
  assert.ok(validSelection(selection))
  for (const value of [null, {}, { model: 'sonnet', effort: 'high' }, { model, effort: 'auto' }, { model: 'gpt-x', effort: 'high' }]) {
    assert.equal(validSelection(value), false)
  }
})

test('inspect starts no process; probe checks the login, then reads applied settings and usage before any message', async t => {
  const double = fakeCli()
  const claude = await seat(t, double)
  assert.equal((await claude.inspect({ selection: { model: 'sonnet', effort: 'high' } })).code, 'claude_selection_required')
  assert.equal((await claude.inspect({ selection })).state, 'ready')
  assert.equal(double.log.spawns.length, 0)
  const report = await claude.probe({ selection })
  assert.equal(report.state, 'ready')
  assert.deepEqual([report.facts.subscription, report.facts.effort, report.facts.quota, report.facts.extraUsage],
    ['max', 'high', '5 小时窗口已用 27%，7 天窗口已用 22%', false])
  assert.deepEqual(double.log.requests, ['initialize', 'get_settings', 'get_usage'])
  assert.equal(double.log.messages.length, 0)
  assert.equal(JSON.stringify(report).includes('example.invalid'), false)
  await report.dispose()
  assert.equal(double.log.killed, 1)
  for (const account of [{ ...login, loggedIn: false }, { ...login, authMethod: 'console' }, { ...login, apiProvider: 'bedrock' },
    { ...login, subscriptionType: null }, { ...login, apiKeySource: 'ANTHROPIC_API_KEY' }]) {
    const other = await seat(t, fakeCli({ login: account }))
    assert.equal((await other.probe({ selection })).code, 'claude_not_subscription_login')
  }
})

test('a session that applied another model or effort, or a full window with extra usage on, is stopped before sending', async t => {
  for (const [changes, pattern, code] of [
    [{ appliedEffort: 'medium' }, /claude-sonnet-5-5 \/ medium，与手选不符/, 'claude_preflight'],
    [{ appliedModel: 'claude-haiku-5-5' }, /claude-haiku-5-5 \/ high，与手选不符/, 'claude_preflight'],
    [{ used: 100, extraUsage: true }, /账号开着超额用量，继续会扣费/, 'claude_quota_full'],
  ]) {
    const { double, report } = await turn(t, changes)
    assert.equal(report.code, code)
    assert.match(report.reason, pattern)
    assert.equal(double.log.messages.length, 0)
  }
  const allowed = await turn(t, { used: 100, extraUsage: true }, { probe: { allowCredits: true } })
  assert.equal(allowed.report.state, 'ready')
})

test('one turn returns the reply, the answering model, the verified effort and the observed route', async t => {
  const seen = []
  const { double, permit, result } = await turn(t, {}, { execute: { onText: text => seen.push(text) } })
  assert.equal(result.text, '收到')
  assert.deepEqual([result.model, result.effort], [model, 'high'])
  assert.deepEqual(result.selectionEvidence, { model: 'response', effort: 'session' })
  assert.equal(result.nativeSessionId, permit.nativeSessionId)
  assert.deepEqual([result.route.apiKeySource, result.route.provider, result.route.usingOverage, result.route.quota, result.route.extraUsage],
    ['none', 'firstParty', false, '5 小时窗口已用 27%，7 天窗口已用 22%', false])
  assert.deepEqual(seen, ['收', '收到'])
  // The CLI's own version rides along, so a refusal right after an update can be told apart.
  assert.equal(result.route.clientVersion, '9.8.7')
  assert.equal(double.log.messages[0].message.content[0].text, '测试')
  assert.equal(double.log.spawns.at(-1).options.env.ANTHROPIC_API_KEY, undefined)
  assert.equal((await permit.execute({ text: '再来', handoffs: [] })).stopped, '同一许可不能发送两次')
  assert.equal(double.log.messages.length, 1)
})

test('the model list comes from the initialize handshake and keeps only full IDs with effort levels', async t => {
  const double = fakeCli({ models: [
    { value: 'default', resolvedModel: 'claude-sonnet-5-5', displayName: 'Default', supportedEffortLevels: ['high'] },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', supportedEffortLevels: ['low', 'high', 'turbo'] },
    { value: 'claude-haiku-4-5', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku 4.5' },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', supportedEffortLevels: ['max'] },
  ] })
  const claude = await seat(t, double)
  assert.deepEqual(await claude.catalog(), [
    { model: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: ['low', 'high'] },
    { model: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['max'] }])
  assert.ok(double.log.spawns[0].args.includes('--no-session-persistence'))
})

test('a different model, key source, tool surface, overage, speed, provider or session never yields a reply', async t => {
  for (const [changes, pattern] of [
    [{ initModel: 'claude-haiku-5-5' }, /启动时的型号与手选不符/], [{ replyModel: 'claude-opus-5-5' }, /应答型号与手选不符/],
    [{ usedModel: 'claude-haiku-5-5' }, /手选之外的型号/], [{ apiKeySource: 'ANTHROPIC_API_KEY' }, /API key/],
    [{ tools: ['Bash'] }, /工具或 MCP 服务器与这一席的权限不符/], [{ content: [{ type: 'tool_use', name: 'Bash', input: {} }] }, /不允许的工具调用/],
    [{ overage: true }, /超额用量/], [{ fast: 'on' }, /标准速度/], [{ provider: 'bedrock' }, /直连渠道/], [{ otherSession: 'X' }, /另一个会话/],
    [{ turns: 2 }, /不止一次模型调用/],
  ]) {
    const { result } = await turn(t, changes)
    assert.match(result.stopped, pattern)
    assert.equal(result.text, undefined)
  }
  const kept = await turn(t, { overage: true }, { probe: { allowCredits: true } })
  assert.deepEqual([kept.result.text, kept.result.route.usingOverage], ['收到', true])
})

test('a previous session is continued with --resume; a missing one is replaced by a new session before anything is sent', async t => {
  const kept = await turn(t, {}, { probe: { resumeSessionId: 'earlier-session' } })
  assert.deepEqual([kept.permit.nativeSessionId, kept.permit.resumed, kept.report.facts.resumed], ['earlier-session', true, true])
  assert.equal(argOf(kept.double.log.spawns.at(-1).args, '--resume'), 'earlier-session')
  const lost = await turn(t, { lostSession: true }, { probe: { resumeSessionId: 'earlier-session' } })
  assert.equal(lost.permit.resumed, false)
  assert.notEqual(lost.permit.nativeSessionId, 'earlier-session')
  assert.ok(lost.double.log.spawns.at(-1).args.includes('--session-id'))
  assert.equal(lost.result.text, '收到')
})

test('file access gives the file tools, sandboxed commands at the write level, and scopes them to the room folder', async t => {
  const ws = '/Users/someone/room folder'
  const write = turnArguments({ selection, sessionId: 'S', access: { level: 'write', workspace: ws } })
  assert.equal(write[write.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write,Bash')
  assert.equal(write[write.indexOf('--add-dir') + 1], ws)
  const settings = JSON.parse(permissionSettings({ level: 'write', workspace: ws }))
  assert.deepEqual(settings.permissions.allow, ['Read(//Users/someone/room folder/**)', 'Edit(//Users/someone/room folder/**)'])
  const home = (await import('node:os')).userInfo().homedir
  assert.deepEqual(settings.sandbox, { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
    filesystem: { denyRead: [home], allowRead: [ws, home + '/.gitconfig', home + '/.claude/shell-snapshots'] } })
  const read = JSON.parse(permissionSettings({ level: 'read', workspace: ws + '/' }))
  assert.deepEqual([read.permissions.allow, read.sandbox], [['Read(//Users/someone/room folder/**)'], undefined])
  const noSandbox = await turn(t, { sandbox: { enabled: false } }, { probe: { access: { level: 'write', workspace: ws } } })
  assert.match(noSandbox.report.reason, /命令沙箱没有按要求生效/)
  // A sandbox that is on but lets commands read the home folder is refused as well, before anything is sent.
  for (const filesystem of [undefined, { denyRead: [], allowRead: [] }, { denyRead: [home], allowRead: [ws, home + '/.ssh'] }]) {
    const open = await turn(t, { sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, ...(filesystem ? { filesystem } : {}) } },
      { probe: { access: { level: 'write', workspace: ws } } })
    assert.match(open.report.reason, /只能读房间的文件夹/)
    assert.equal(open.double.log.messages.length, 0)
  }
  const ok = await turn(t, {}, { probe: { access: { level: 'write', workspace: ws } } })
  assert.equal(ok.result.text, '收到')
  assert.match(ok.double.log.messages[0].message.content[0].text, /你可以读取和修改工作文件夹/)
})

test('a turn with file tools may take several model calls; tool use, commands and refusals are recorded', () => {
  const reader = createTurnReader({ sessionId: 'S', model, tools: ['Read', 'Glob', 'Grep', 'Bash'] })
  reader.push({ type: 'system', subtype: 'init', session_id: 'S', model, apiKeySource: 'none', tools: ['Grep', 'Read', 'Glob', 'Bash'], mcp_servers: [] })
  reader.push({ type: 'assistant', session_id: 'S', parent_tool_use_id: null, message: { model, content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/w/notes.txt' } }] } })
  reader.push({ type: 'assistant', session_id: 'S', parent_tool_use_id: null, message: { model, content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } })
  reader.push({ type: 'assistant', session_id: 'S', parent_tool_use_id: null, message: { model, content: [{ type: 'text', text: '口令是 42' }] } })
  reader.push({ type: 'result', subtype: 'success', is_error: false, session_id: 'S', num_turns: 3, result: '口令是 42',
    modelUsage: { [model]: { provider: 'firstParty' } }, permission_denials: [{ tool_name: 'Read', tool_input: { file_path: '/etc/hosts' } }] })
  const out = reader.finish()
  assert.deepEqual([out.ok, out.text, out.activity], [true, '口令是 42', ['读取 /w/notes.txt', '运行 ls', '被拒绝：读取 /etc/hosts']])
})

test('on a resumed session only the models this turn called count; totals restored from earlier turns carry no provider', () => {
  const run = (modelUsage, web = false) => {
    const reader = createTurnReader({ sessionId: 'S', model, web })
    reader.push({ type: 'system', subtype: 'init', session_id: 'S', model, apiKeySource: 'none', tools: [], mcp_servers: [] })
    reader.push({ type: 'assistant', session_id: 'S', parent_tool_use_id: null, message: { model, content: [{ type: 'text', text: '好' }] } })
    reader.push({ type: 'result', subtype: 'success', is_error: false, session_id: 'S', num_turns: 1, result: '好', modelUsage })
    return reader.finish()
  }
  // As seen on 2026-12-02: an earlier web turn used the helper model; the next turn, without it, was refused.
  const restored = { inputTokens: 24061, outputTokens: 2210, webSearchRequests: 1, costUSD: 0.0135, contextWindow: 200000 }
  const kept = run({ [model]: { provider: 'firstParty', contextWindow: 1000000 }, 'claude-haiku-5-5': restored })
  assert.deepEqual([kept.ok, kept.route.provider, kept.route.helperModels, kept.route.contextWindow], [true, 'firstParty', undefined, 1000000])
  const helper = run({ [model]: { provider: 'firstParty' }, 'claude-haiku-5-5': { provider: 'firstParty' } }, true)
  assert.deepEqual([helper.ok, helper.route.helperModels], [true, 'claude-haiku-5-5'])
  assert.match(run({ [model]: { provider: 'firstParty' }, 'claude-haiku-5-5': { provider: 'bedrock' } }, true).reason, /直连渠道/)
  assert.match(run({ [model]: { provider: 'firstParty' }, 'claude-haiku-5-5': { provider: 'firstParty' } }).reason, /手选之外的型号/)
  assert.match(run({ [model]: { ...restored } }).reason, /手选之外的型号/)
  assert.match(run({ [model]: { provider: undefined, contextWindow: 1 }, x: restored }).reason, /直连渠道/)
})

test('cancelling asks the CLI to interrupt and reports whether it confirmed; the offline switch keeps the seat closed', async t => {
  const controller = new AbortController()
  let stopped
  const confirmed = new Promise(resolve => { stopped = resolve })
  const double = fakeCli({ hang: true })
  const claude = await seat(t, double)
  const report = await claude.probe({ selection })
  const permit = await report.authorize({ taskId: 'T', opId: 'T/claude', selection, scope: 'single' })
  const pending = permit.execute({ text: '测试', handoffs: [], signal: controller.signal, onStopped: stopped })
  while (!double.log.messages.length) await new Promise(r => setTimeout(r, 5))
  controller.abort()
  assert.match((await pending).stopped, /已取消/)
  assert.equal(await confirmed, true)
  assert.ok(double.log.requests.includes('interrupt'))

  const quiet = fakeCli()
  const offline = await seat(t, quiet, { offline: () => true })
  assert.equal((await offline.probe({ selection })).code, 'offline')
  assert.equal(quiet.log.spawns.length, 0)
})

test('at the ask level the CLI asks before edits and commands: inside the folder Yan decides, outside is refused', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'airoom-claude-ask-'))
  t.after(() => rm(folder, { force: true, recursive: true }))
  const asked = []
  const approve = async request => { asked.push(request); return request.kind === 'edit' }
  const { double, result } = await turn(t, { prompts: [
    { tool_name: 'Write', input: { file_path: join(folder, 'a.txt'), content: 'x' } },
    { tool_name: 'Bash', input: { command: 'rm -rf build' } },
    { tool_name: 'Edit', input: { file_path: '/etc/hosts' } }] },
  { probe: { access: { level: 'ask', workspace: folder } }, execute: { approve } })
  const args = double.log.spawns.at(-1).args
  assert.equal(argOf(args, '--permission-mode'), 'default')
  assert.equal(argOf(args, '--permission-prompt-tool'), 'stdio')
  assert.deepEqual(JSON.parse(argOf(args, '--settings')).permissions.allow, ['Read(/' + folder + '/**)'])
  assert.equal(JSON.parse(argOf(args, '--settings')).sandbox.autoAllowBashIfSandboxed, false)
  assert.deepEqual(asked.map(item => [item.kind, item.summary]), [['edit', '写入 ' + join(folder, 'a.txt')], ['command', '运行 rm -rf build']])
  assert.deepEqual(double.log.answers.map(answer => answer.response.behavior), ['allow', 'deny', 'deny'])
  assert.equal(double.log.answers[0].response.updatedInput.content, 'x')
  assert.equal(result.text, '收到')
  assert.deepEqual(result.activity.filter(line => /允许|拒绝/.test(line)), ['已允许：写入 ' + join(folder, 'a.txt'), '已拒绝：运行 rm -rf build', '自动拒绝：修改 /etc/hosts'])
  assert.equal(insideFolder(join(folder, '../x'), folder), false)
})

test('a seat that may only write without asking refuses any permission prompt itself', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'airoom-claude-write-'))
  t.after(() => rm(folder, { force: true, recursive: true }))
  let asked = 0
  const { double } = await turn(t, { prompts: [{ tool_name: 'Bash', input: { command: 'curl example.invalid' } }] },
    { probe: { access: { level: 'write', workspace: folder } }, execute: { approve: async () => { asked++; return true } } })
  assert.equal(asked, 0)
  assert.equal(double.log.answers[0].response.behavior, 'deny')
})

test('steering interrupts the reply and continues the same session with what Yan added', async t => {
  let steer
  const double = fakeCli({ holdFirst: true })
  const claude = await seat(t, double)
  const report = await claude.probe({ selection })
  const permit = await report.authorize({ taskId: 'T', opId: 'T/claude', selection, scope: 'single' })
  const texts = []
  const running = permit.execute({ text: '写一首诗', handoffs: [], onText: text => texts.push(text), onSteerReady: fn => { steer = fn } })
  while (!texts.length) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(await steer('改成五言'), true)
  const result = await running
  assert.equal(result.text, '收到')
  assert.equal(double.log.messages.length, 2)
  assert.match(double.log.messages[1].message.content[0].text, /途中补充[\s\S]*改成五言/)
  assert.ok(result.activity.includes('Yan 中途补充：改成五言'))
  assert.equal(await steer('再改'), false)
})

test('with file access and Pacer on this Mac, the seat gets Pacer\'s server and its PreToolUse hook, without --safe-mode', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'airoom-claude-pacer-'))
  t.after(() => rm(folder, { force: true, recursive: true }))
  const pacer = pacerSetup('/Users/someone', path => !path.startsWith('/opt/'))
  assert.deepEqual(pacer.mcp.args, ['-S', '/Users/someone/.claude/pacer/plugin/pacer/progress_mcp.py', '--home', '/Users/someone/.claude'])
  assert.equal(pacer.mcp.command, '/usr/bin/python3')
  assert.equal(pacerSetup('/Users/someone', () => false), null)
  const text = turnArguments({ selection, sessionId: 'S', pacer })
  assert.ok(text.includes('--safe-mode') && argOf(text, '--mcp-config') === '{"mcpServers":{}}')
  // Without Pacer set up, a progress call is a tool this seat does not have, and the reply is refused.
  const { result } = await turn(t, { content: [{ type: 'tool_use', id: 'p1', name: pacerTool, input: { percent: 40 } }, { type: 'text', text: '收到' }] },
    { probe: { access: { level: 'write', workspace: folder } } })
  assert.match(result.stopped, /不允许的工具调用/)
  const double2 = fakeCli({ content: [{ type: 'tool_use', id: 'p1', name: pacerTool, input: { percent: 40 } }, { type: 'text', text: '收到' }] })
  const claude = await seat(t, double2, { pacer })
  const report = await claude.probe({ selection, access: { level: 'write', workspace: folder } })
  const permit = await report.authorize({ taskId: 'T', opId: 'T/claude', selection, scope: 'single' })
  const done = await permit.execute({ text: '测试', handoffs: [] })
  const args = double2.log.spawns.at(-1).args
  assert.ok(!args.includes('--safe-mode') && args.includes('--setting-sources'))
  assert.deepEqual(Object.keys(JSON.parse(argOf(args, '--mcp-config')).mcpServers), ['pacer'])
  assert.equal(argOf(args, '--allowedTools'), pacerTool)
  const settings = JSON.parse(argOf(args, '--settings'))
  assert.deepEqual(settings.hooks.PreToolUse.map(group => group.matcher), [pacerTool])
  assert.match(argOf(args, '--append-system-prompt'), /mcp__pacer__report_progress/)
  assert.equal(done.text, '收到')
  assert.ok(done.activity.includes('报告进度（Pacer） 40%'))
})

test('this turn\'s tokens come from the result; a Pacer percentage is passed on as it is reported', async t => {
  const { result } = await turn(t, { usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 9000, output_tokens: 45 } })
  assert.deepEqual([result.route.tokensInput, result.route.tokensOutput, result.route.tokensCacheRead, result.route.tokensText], [312, 45, 9000, '输入 312 · 输出 45 · 缓存 9000'])
  const seen = []
  const reader = createTurnReader({ sessionId: 's', model, tools: ['Read', pacerTool], servers: ['pacer'], onProgress: percent => seen.push(percent) })
  reader.push({ type: 'system', subtype: 'init', session_id: 's', model, apiKeySource: 'none', tools: ['Read', pacerTool], mcp_servers: [{ name: 'pacer' }] })
  reader.push({ type: 'assistant', session_id: 's', parent_tool_use_id: null, message: { model, content: [{ type: 'tool_use', name: pacerTool, input: { percent: 40 } }] } })
  assert.deepEqual(seen, [40])
})

test('asked to predict, the seat starts the CLI with prompt suggestions and passes on its guess after the reply', async t => {
  assert.ok(!turnArguments({ selection, sessionId: 's' }).some(arg => arg.startsWith('--prompt-suggestions')))
  assert.ok(turnArguments({ selection, sessionId: 's', access: { level: 'text', suggest: true } }).includes('--prompt-suggestions=true'))
  const guesses = []
  let resolveGuess
  const guessed = new Promise(resolve => { resolveGuess = resolve })
  const { double, result } = await turn(t, { suggestion: '  那就按这个方案做吧  ' },
    { probe: { access: { level: 'text', suggest: true } }, execute: { onSuggestion: text => { guesses.push(text); resolveGuess() } } })
  // The reply is back before the guess arrives.
  assert.equal(result.text, '收到')
  assert.deepEqual(guesses, [])
  await guessed
  assert.deepEqual(guesses, ['那就按这个方案做吧'])
  await new Promise(resolve => setTimeout(resolve, 20))
  // The process is let go once the guess is in.
  assert.ok(double.log.spawns.at(-1).args.includes('--prompt-suggestions=true'))
  // Not asked: the CLI is started without the flag and nothing is waited for.
  const plain = await turn(t, {}, { execute: { onSuggestion: () => guesses.push('x') } })
  assert.ok(!plain.double.log.spawns.at(-1).args.some(arg => arg.startsWith('--prompt-suggestions')))
  assert.equal(guesses.length, 1)
})

test('desktop memory: the room folders\' Claude Code memory goes into the system prompt of that turn, and the receipt says how much', async t => {
  const home = await mkdtemp(join(tmpdir(), 'airoom-claude-home-'))
  t.after(() => rm(home, { force: true, recursive: true }))
  const folder = join(home, 'Projects', 'AI Room')
  const memoryDir = join(home, '.claude', 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'), 'memory')
  await mkdir(memoryDir, { recursive: true })
  await writeFile(join(memoryDir, 'MEMORY.md'), '- [中文](reply.md) — 用中文回答')
  await writeFile(join(memoryDir, 'reply.md'), '所有回复用中文。')
  const double = fakeCli()
  const claude = await seat(t, double, { home })
  assert.match(claude.desktopMemory([folder]), /^找到：AI Room（2 个文件，\d+ 字）。$/)
  assert.match(claude.desktopMemory([]), /还没附文件夹/)
  const report = await claude.probe({ selection, access: { level: 'text', desktopMemory: true, memoryFolders: [folder] } })
  assert.equal(report.state, 'ready')
  assert.equal(report.facts.desktopMemory, true)
  const args = double.log.spawns.at(-1).args
  const prompt = args[args.indexOf('--append-system-prompt') + 1]
  assert.match(prompt, /^你在 AI Room 群聊里担任 Claude 席位。[\s\S]*只读地带进来[\s\S]*### MEMORY\.md[\s\S]*所有回复用中文。/)
  assert.equal(double.log.spawns.at(-1).options.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
  const permit = await report.authorize({ taskId: 'T', opId: 'T/claude', selection, scope: 'single' })
  const result = await permit.execute({ text: '测试', handoffs: [] })
  assert.equal(result.text, '收到')
  assert.deepEqual([result.route.desktopMemory, result.route.memorySources, result.route.memoryChars > 20], [true, 1, true])
  // Switched off, nothing of it reaches the CLI.
  const plain = await turn(t)
  const plainPrompt = plain.double.log.spawns.at(-1).args
  assert.ok(!plainPrompt[plainPrompt.indexOf('--append-system-prompt') + 1].includes('只读地带进来'))
  assert.equal(plain.result.route.desktopMemory, undefined)
})

test('a one-off ask (routing, a room summary) is not saved by the CLI; ordinary turns are', () => {
  const once = turnArguments({ selection, sessionId: 'S', access: { level: 'text', oneOff: true } })
  assert.ok(once.includes('--no-session-persistence'))
  assert.equal(once[once.indexOf('--session-id') + 1], 'S')
  assert.ok(!turnArguments({ selection, sessionId: 'S' }).includes('--no-session-persistence'))
})

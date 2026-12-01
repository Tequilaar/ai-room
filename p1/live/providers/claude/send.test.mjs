import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeSeat } from './index.mjs'
import { cleanEnvironment, createTurnReader, permissionSettings, statusArguments, turnArguments, validSelection } from './send.mjs'

// Synthetic frames in the shape the official CLI 2.1.317 printed for one real turn. No real IDs.
const model = 'claude-sonnet-5-5'
const selection = { model, effort: 'high' }
const frames = (sessionId, changes = {}) => {
  const usage = { [changes.usedModel ?? model]: { provider: changes.provider ?? 'firstParty' } }
  return [
    { type: 'system', subtype: 'init', session_id: sessionId, model: changes.initModel ?? model,
      apiKeySource: changes.apiKeySource ?? 'none', tools: changes.tools ?? [], mcp_servers: [], fast_mode_state: 'off' },
    { type: 'assistant', session_id: sessionId, parent_tool_use_id: null,
      message: { id: 'msg-1', model: changes.replyModel ?? model, content: changes.content ?? [{ type: 'text', text: '收到' }] } },
    { type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '收' } } },
    { type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '到' } } },
    { type: 'rate_limit_event', session_id: sessionId, rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour',
      overageStatus: 'rejected', isUsingOverage: changes.overage ?? false,
      unifiedWindows: { five_hour: { utilization: 0.27, status: 'allowed' }, seven_day: { utilization: 0.22, status: 'allowed' } } } },
    { type: 'result', subtype: 'success', is_error: false, session_id: sessionId, num_turns: 1, result: '收到',
      fast_mode_state: changes.fast ?? 'off', usage: { speed: 'standard' }, modelUsage: usage },
  ]
}

// Stands in for child_process.spawn. Records what the seat would launch and plays back frames.
function fakeCli(script) {
  const calls = []
  const spawnFn = (binary, args, options) => {
    const child = new EventEmitter()
    const call = { binary, args, options, input: '', killed: false }
    calls.push(call)
    child.stdout = new PassThrough()
    child.stdin = new PassThrough()
    child.stdin.on('data', chunk => { call.input += chunk })
    child.exitCode = null
    child.signalCode = null
    child.kill = () => {
      if (child.exitCode !== null) return
      call.killed = true
      child.exitCode = 143
      child.stdout.end()
      setImmediate(() => child.emit('close', 143))
    }
    setImmediate(async () => {
      const output = await script(call)
      if (output === 'hang') return
      if (child.exitCode !== null) return
      child.stdout.write(output)
      child.stdout.end()
      child.exitCode = 0
      setImmediate(() => child.emit('close', 0))
    })
    return child
  }
  return { calls, spawnFn }
}
const sessionOf = call => call.args[call.args.indexOf(call.args.includes('--resume') ? '--resume' : '--session-id') + 1]
const ndjson = list => list.map(frame => JSON.stringify(frame)).join('\n') + '\n'
const login = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max', email: 'not-kept@example.invalid' }
function cli(changes, account = login) {
  return fakeCli(call => call.args.includes('auth') ? JSON.stringify(account) : ndjson(frames(sessionOf(call), changes)))
}
async function seat(t, cliDouble) {
  const cwd = await mkdtemp(join(tmpdir(), 'airoom-claude-seat-'))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  return createClaudeSeat({ binary: process.execPath, spawnFn: cliDouble.spawnFn, cwd, offline: () => false })
}
async function send(t, changes) {
  const double = cli(changes)
  const claude = await seat(t, double)
  const permit = await claude.authorize({ taskId: 'T', opId: 'T/claude', selection })
  const result = await permit.execute({ text: '测试', handoffs: [] })
  return { double, permit, result }
}

test('launch uses a whitelisted environment, no tools, no MCP and the stated model and effort', () => {
  assert.deepEqual(Object.keys(cleanEnvironment()).sort(), ['DISABLE_AUTOUPDATER', 'HOME', 'LANG', 'LOGNAME', 'PATH', 'USER'])
  const args = turnArguments({ selection, sessionId: 'S' })
  for (const [flag, value] of [['--tools', ''], ['--model', model], ['--effort', 'high'], ['--session-id', 'S'],
    ['--setting-sources', ''], ['--mcp-config', '{"mcpServers":{}}']]) assert.equal(args[args.indexOf(flag) + 1], value)
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--print']) assert.ok(args.includes(flag))
  assert.ok(!args.includes('--fallback-model') && !args.includes('--resume'))
  assert.deepEqual(statusArguments.slice(-3), ['auth', 'status', '--json'])
})

test('only full model IDs and known effort levels can be selected', () => {
  assert.ok(validSelection(selection))
  for (const value of [null, {}, { model: 'sonnet', effort: 'high' }, { model, effort: 'auto' }, { model: 'gpt-x', effort: 'high' }]) {
    assert.equal(validSelection(value), false)
  }
})

test('inspect starts no process; probe requires a subscription login and keeps no identity', async t => {
  const double = cli()
  const claude = await seat(t, double)
  assert.equal((await claude.inspect({ selection: { model: 'sonnet', effort: 'high' } })).code, 'claude_selection_required')
  assert.equal((await claude.inspect({ selection })).state, 'ready')
  assert.equal(double.calls.length, 0)
  const report = await claude.probe({ selection })
  assert.equal(report.state, 'ready')
  assert.equal(report.facts.subscription, 'max')
  assert.equal(JSON.stringify(report).includes('example.invalid'), false)
  for (const account of [{ ...login, loggedIn: false }, { ...login, authMethod: 'console' }, { ...login, apiProvider: 'bedrock' },
    { ...login, subscriptionType: null }, { ...login, apiKeySource: 'ANTHROPIC_API_KEY' }]) {
    const other = await seat(t, cli({}, account))
    assert.equal((await other.probe({ selection })).code, 'claude_not_subscription_login')
  }
  const silent = await seat(t, fakeCli(() => 'not json'))
  assert.equal((await silent.probe({ selection })).code, 'claude_login_unreadable')
})

test('one turn returns the reply, the answering model and the observed route', async t => {
  const { double, permit, result } = await send(t)
  assert.equal(result.text, '收到')
  assert.equal(result.model, model)
  assert.equal(result.nativeSessionId, permit.nativeSessionId)
  assert.deepEqual(result.selectionEvidence, { model: 'response', effort: 'request' })
  assert.deepEqual(result.route, { apiKeySource: 'none', provider: 'firstParty', speed: 'standard', fastMode: 'off',
    limitWindow: 'five_hour', limitStatus: 'allowed', usingOverage: false, overageStatus: 'rejected', useCredits: false,
    quota: '5 小时窗口已用 27%，7 天窗口已用 22%' })
  assert.equal(double.calls.length, 1)
  assert.equal(double.calls[0].input, '测试')
  assert.equal(double.calls[0].options.env.ANTHROPIC_API_KEY, undefined)
  assert.equal((await permit.execute({ text: '再来', handoffs: [] })).stopped, '同一许可不能发送两次')
  assert.equal(double.calls.length, 1)
})

test('the reply text is passed on while it is generated', async t => {
  const double = cli()
  const claude = await seat(t, double)
  const permit = await claude.authorize({ taskId: 'T', opId: 'T/claude', selection })
  const seen = []
  await permit.execute({ text: '测试', handoffs: [], onText: text => seen.push(text) })
  assert.deepEqual(seen, ['收', '收到'])
  assert.ok(double.calls[0].args.includes('--include-partial-messages'))
})

test('the model list comes from the initialize handshake and keeps only full IDs with effort levels', async t => {
  const double = fakeCli(call => new Promise(resolve => {
    call.options && setTimeout(() => {
      const request = JSON.parse(call.input.split('\n')[0])
      resolve(ndjson([{ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response: { models: [
        { value: 'default', resolvedModel: 'claude-sonnet-5-5', displayName: 'Default', supportedEffortLevels: ['high'] },
        { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', supportedEffortLevels: ['low', 'high', 'turbo'] },
        { value: 'claude-haiku-4-5', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku 4.5' },
        { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', supportedEffortLevels: ['max'] },
      ] } } }]))
    }, 5)
  }))
  const claude = await seat(t, double)
  assert.deepEqual(await claude.catalog(), [
    { model: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: ['low', 'high'] },
    { model: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['max'] }])
  assert.ok(double.calls[0].args.includes('--no-session-persistence'))
  assert.equal(JSON.parse(double.calls[0].input.split('\n')[0]).request.subtype, 'initialize')
})

test('earlier seats are passed along with the original text', async t => {
  const double = cli()
  const claude = await seat(t, double)
  const permit = await claude.authorize({ taskId: 'T', opId: 'T/claude', selection })
  await permit.execute({ text: '原文', handoffs: [{ seat: 'neon', text: '需求清单' }] })
  assert.match(double.calls[0].input, /^原文\n\n[\s\S]*【基米氖 的产物】\n需求清单$/)
})

test('a different model, key source, tool surface, overage, speed or provider never yields a reply', async t => {
  for (const [changes, pattern] of [
    [{ initModel: 'claude-haiku-5-5' }, /启动时的型号与手选不符/], [{ replyModel: 'claude-opus-5-5' }, /应答型号与手选不符/],
    [{ usedModel: 'claude-haiku-5-5' }, /手选之外的型号/], [{ apiKeySource: 'ANTHROPIC_API_KEY' }, /API key/],
    [{ tools: ['Bash'] }, /工具或 MCP/], [{ content: [{ type: 'tool_use', name: 'Bash' }] }, /工具调用/],
    [{ overage: true }, /超额用量/], [{ fast: 'on' }, /标准速度/], [{ provider: 'bedrock' }, /直连渠道/],
  ]) {
    const { result } = await send(t, changes)
    assert.match(result.stopped, pattern)
    assert.equal(result.text, undefined)
    assert.equal(result.model, undefined)
  }
})

test('a reply that used overage is kept only when credits are allowed for the seat', async t => {
  const double = cli({ overage: true })
  const claude = await seat(t, double)
  const permit = await claude.authorize({ taskId: 'T', opId: 'T/claude', selection, allowCredits: true })
  const result = await permit.execute({ text: '测试', handoffs: [] })
  assert.equal(result.text, '收到')
  assert.deepEqual([result.route.usingOverage, result.route.useCredits], [true, true])
})

test('a previous session is continued with --resume, and a missing one is reported as not sent', async t => {
  const double = cli()
  const claude = await seat(t, double)
  const permit = await claude.authorize({ taskId: 'T', opId: 'T/claude', selection, resumeSessionId: 'earlier-session' })
  assert.deepEqual([permit.nativeSessionId, permit.resumed], ['earlier-session', true])
  const context = { lines: [{ author: 'yan', to: 'codex', text: '帮我看看' }], omitted: 2 }
  assert.equal((await permit.execute({ text: '继续', handoffs: [], context })).text, '收到')
  const call = double.calls[0]
  assert.equal(call.args[call.args.indexOf('--resume') + 1], 'earlier-session')
  assert.ok(!call.args.includes('--session-id'))
  assert.match(call.input, /^以下是房间里在你上次发言之后的记录[\s\S]*（更早的 2 条已省略）[\s\S]*\[Yan → @Codex\]: 帮我看看[\s\S]*继续$/)

  const gone = fakeCli(call => ndjson([{ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, session_id: sessionOf(call) }]))
  const other = await seat(t, gone)
  const lost = await (await other.authorize({ taskId: 'T', opId: 'T/claude', selection, resumeSessionId: 'earlier-session' })).execute({ text: 'x', handoffs: [] })
  assert.match(lost.stopped, /找不到要接续的会话/)
  assert.equal(lost.sessionLost, true)
  const fresh = await (await other.authorize({ taskId: 'T', opId: 'T/claude', selection })).execute({ text: 'x', handoffs: [] })
  assert.equal(fresh.sessionLost, undefined)
})

test('file access gives the file tools and scopes reading and editing to the room folder with the CLI\'s own rules', () => {
  const ws = '/Users/someone/room folder'
  const write = turnArguments({ selection, sessionId: 'S', access: { level: 'write', workspace: ws } })
  assert.equal(write[write.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write')
  assert.equal(write[write.indexOf('--add-dir') + 1], ws)
  assert.equal(write[write.indexOf('--permission-mode') + 1], 'dontAsk')
  assert.deepEqual(JSON.parse(write[write.indexOf('--settings') + 1]), JSON.parse(permissionSettings({ level: 'write', workspace: ws })))
  assert.deepEqual(JSON.parse(permissionSettings({ level: 'read', workspace: ws + '/' })).permissions,
    { defaultMode: 'dontAsk', allow: ['Read(//Users/someone/room folder/**)'] })
  assert.deepEqual(JSON.parse(permissionSettings({ level: 'write', workspace: ws })).permissions.allow,
    ['Read(//Users/someone/room folder/**)', 'Edit(//Users/someone/room folder/**)'])
  const text = turnArguments({ selection, sessionId: 'S' })
  assert.equal(text[text.indexOf('--tools') + 1], '')
  assert.ok(!text.includes('--add-dir') && !text.includes('--settings'))
})

test('a turn with file tools may take several model calls; tool use and refusals are recorded', () => {
  const reader = createTurnReader({ sessionId: 'S', model, tools: ['Read', 'Glob', 'Grep'] })
  reader.push({ type: 'system', subtype: 'init', session_id: 'S', model, apiKeySource: 'none', tools: ['Grep', 'Read', 'Glob'], mcp_servers: [] })
  reader.push({ type: 'assistant', session_id: 'S', parent_tool_use_id: null, message: { model, content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/w/notes.txt' } }] } })
  reader.push({ type: 'user', session_id: 'S', parent_tool_use_id: null, message: { content: [{ type: 'tool_result' }] } })
  reader.push({ type: 'assistant', session_id: 'S', parent_tool_use_id: null, message: { model, content: [{ type: 'text', text: '口令是 42' }] } })
  reader.push({ type: 'result', subtype: 'success', is_error: false, session_id: 'S', num_turns: 3, result: '口令是 42',
    modelUsage: { [model]: { provider: 'firstParty' } }, permission_denials: [{ tool_name: 'Read', tool_input: { file_path: '/etc/hosts' } }] })
  assert.deepEqual(reader.finish(), { ok: true, text: '口令是 42', route: reader.finish().route, activity: ['读取 /w/notes.txt', '被拒绝：读取 /etc/hosts'] })
  const strict = createTurnReader({ sessionId: 'S', model, tools: ['Read'] })
  strict.push({ type: 'system', subtype: 'init', session_id: 'S', model, apiKeySource: 'none', tools: ['Read', 'Bash'], mcp_servers: [] })
  assert.match(strict.stopped, /工具或 MCP 服务器与这一席的权限不符/)
  const tool = createTurnReader({ sessionId: 'S', model, tools: ['Read'] })
  tool.push({ type: 'system', subtype: 'init', session_id: 'S', model, apiKeySource: 'none', tools: ['Read'], mcp_servers: [] })
  tool.push({ type: 'assistant', session_id: 'S', parent_tool_use_id: null, message: { model, content: [{ type: 'tool_use', name: 'Write', input: {} }] } })
  assert.match(tool.stopped, /不允许的工具调用/)
})

test('a wrong start-up report ends the child before the reply; silence and cancellation stay unknown', async t => {
  const early = fakeCli(call => ndjson([frames(sessionOf(call), { apiKeySource: 'apiKeyHelper' })[0]]))
  const reader = createTurnReader({ sessionId: 'S', model })
  reader.push(frames('S', { apiKeySource: 'apiKeyHelper' })[0])
  assert.match(reader.stopped, /API key/)
  const claude = await seat(t, early)
  const first = await (await claude.authorize({ taskId: 'T', opId: 'T/claude', selection })).execute({ text: 'x', handoffs: [] })
  assert.match(first.stopped, /API key/)

  const empty = await seat(t, fakeCli(() => ''))
  const none = await (await empty.authorize({ taskId: 'T', opId: 'T/claude', selection })).execute({ text: 'x', handoffs: [] })
  assert.match(none.stopped, /没有收到/)

  const hanging = fakeCli(() => 'hang')
  const waiting = await seat(t, hanging)
  const controller = new AbortController()
  const pending = (await waiting.authorize({ taskId: 'T', opId: 'T/claude', selection })).execute({ text: 'x', handoffs: [], signal: controller.signal })
  while (!hanging.calls.length) await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  assert.match((await pending).stopped, /已取消/)
  assert.equal(hanging.calls[0].killed, true)
})

test('the offline switch refuses to authorize and a frame from another session is rejected', async t => {
  const double = cli()
  const cwd = await mkdtemp(join(tmpdir(), 'airoom-claude-seat-'))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  const offline = createClaudeSeat({ binary: process.execPath, spawnFn: double.spawnFn, cwd, offline: () => true })
  assert.equal((await offline.inspect({ selection })).code, 'offline')
  assert.equal(await offline.authorize({ taskId: 'T', opId: 'T/claude', selection }), null)
  assert.equal(double.calls.length, 0)
  const reader = createTurnReader({ sessionId: 'mine', model })
  for (const frame of frames('someone-else')) reader.push(frame)
  assert.match(reader.finish().reason, /另一个会话/)
})

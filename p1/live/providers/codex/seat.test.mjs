import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { argumentsFor, cleanEnvironment, configuredMcpServers, createCodexSeat, launchArguments, validSelection, versionIn } from './seat.mjs'

// A stand-in for the official app-server that speaks the same newline-delimited protocol. Synthetic values only.
const selection = { model: 'fixture-codex', effort: 'medium' }
const limits = (used, credits = { hasCredits: true, unlimited: false, balance: '10' }) =>
  ({ rateLimits: { limitId: 'codex', primary: { usedPercent: used }, secondary: null, credits } })
function fakeServer(changes = {}) {
  const log = { spawns: [], methods: [], killed: 0, turnInput: null }
  const spawnFn = (binary, args, options) => {
    const child = new EventEmitter()
    log.spawns.push({ binary, args, options })
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    child.kill = () => { if (child.exitCode !== null) return; log.killed++; child.exitCode = 143; child.stdout.end(); setImmediate(() => child.emit('close', 143)) }
    const send = message => { if (child.exitCode === null) child.stdout.write(JSON.stringify(message) + '\n') }
    const note = (method, params) => send({ method, params })
    let limitReads = 0, buffer = ''
    child.stdin.on('data', chunk => {
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
        if (!message.method) { if (message.id === 'srv-1') log.answers = [...(log.answers ?? []), message.result ?? message.error]; continue }
        log.methods.push(message.method)
        const reply = result => send({ id: message.id, result })
        switch (message.method) {
          case 'initialize': log.experimental = message.params?.capabilities?.experimentalApi === true; reply(changes.userAgent ? { userAgent: changes.userAgent } : {}); break
          case 'account/read': reply({ requiresOpenaiAuth: true, account: changes.account ?? { type: 'chatgpt', planType: 'plus', email: 'not-kept@example.invalid' } }); break
          case 'mcpServerStatus/list':
            reply({ data: (changes.mcp ?? [{ name: 'pacer_progress', tools: { report_progress: {} } }, { name: 'wallet', tools: {} }]), nextCursor: null }); break
          case 'config/read': {
            const joined = args.join(' ')
            const memoriesOn = !/--disable memories\b/.test(joined)
            // The permission profile as Codex reads it back from the command line.
            const profileArg = args.find(arg => arg.startsWith('permissions.airoom.filesystem='))
            const filesystem = profileArg ? Object.fromEntries([...profileArg.matchAll(/"((?:[^"\\]|\\.)*)"="(read|write|deny)"/g)].map(m => [m[1].replace(/\\(.)/g, '$1'), m[2]])) : null
            reply({ config: { web_search: changes.webSearch ?? /web_search="(\w+)"/.exec(joined)?.[1] ?? null, features: { memories: changes.memoriesFeature ?? memoriesOn },
              ...(filesystem ? { default_permissions: 'airoom', permissions: { airoom: { filesystem: changes.profile ?? { glob_scan_max_depth: null, ...filesystem } } } } : {}),
              memories: changes.memoryConfig ?? { generate_memories: !/memories\.generate_memories=false/.test(joined), use_memories: true } } }); break
          }
          case 'thread/memory/read': {
            log.memoryRead = message.params
            // Like the real app-server: an experimental method, refused unless the connection asked for those.
            if (changes.memoryReadFails || log.experimental !== true) { send({ id: message.id, error: { code: -32600, message: 'requires experimentalApi capability' } }); break }
            const on = !/--disable memories\b/.test(args.join(' '))
            reply({ summary: changes.memorySummary !== undefined ? changes.memorySummary : on ? '合成的记忆摘要' : null }); break
          }
          case 'turn/steer':
            log.steer = message.params
            reply({ turnId: 'turn-1' }); break
          case 'turn/interrupt':
            reply({})
            note('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted', error: null } })
            break
          case 'account/rateLimits/read':
            reply(limitReads++ === 0 ? (changes.limits ?? limits(40)) : (changes.limitsAfter ?? changes.limits ?? limits(41))); break
          case 'model/list': reply({ data: [{ model: 'fixture-codex', displayName: 'Fixture Codex', defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] }, { model: 'no-efforts', supportedReasoningEfforts: [] }], nextCursor: null }); break
          case 'thread/resume':
            if (changes.threadLost) { send({ id: message.id, error: { code: -32000, message: 'not found' } }); break }
            reply({ thread: { id: message.params.threadId, cwd: message.params.cwd, projectId: changes.resumeProject ?? null, ...(changes.resumePath ? { path: changes.resumePath } : {}) }, model: changes.resumeModel ?? message.params.model,
              ...(message.params.permissions ? { activePermissionProfile: { id: message.params.permissions } } : {}),
              reasoningEffort: message.params.config.model_reasoning_effort }); break
          case 'thread/fork':
            log.fork = message.params
            if (changes.forkFails) { send({ id: message.id, error: { code: -32000, message: 'no' } }); break }
            reply({ thread: { id: 'fork-1' } }); break
          case 'thread/unsubscribe': reply({}); break
          case 'project/list':
            log.projectLists = (log.projectLists ?? 0) + 1
            reply({ data: changes.projects ?? [], nextCursor: null }); break
          case 'project/create':
            log.projectCreate = message.params
            reply({ project: { id: 'proj-new', name: message.params.name, roots: message.params.roots } }); break
          case 'thread/metadata/update':
            log.metadata = [...(log.metadata ?? []), message.params]
            reply({}); break
          case 'thread/start':
            log.threadStarts = [...(log.threadStarts ?? []), message.params]
            log.threadStart = message.params
            if (changes.projectGone && message.params.projectId) { send({ id: message.id, error: { code: -32000, message: 'project not found' } }); break }
            reply({ thread: { id: 'thread-1', projectId: message.params.projectId ?? null }, model: changes.threadModel ?? message.params.model,
              ...(message.params.permissions && !changes.profileIgnored ? { activePermissionProfile: { id: message.params.permissions } } : {}),
              reasoningEffort: changes.threadEffort ?? message.params.config.model_reasoning_effort }); break
          case 'turn/start': {
            // The prediction turn on the ephemeral fork: one answer in the asked shape.
            if (message.params.threadId === 'fork-1') {
              log.forkTurn = message.params
              reply({ turn: { id: 'turn-f' } })
              note('item/completed', { threadId: 'fork-1', turnId: 'turn-f', item: { type: 'agentMessage', id: 'f1', text: changes.prediction ?? '{"next":"  好，那就合并吧  "}' } })
              note('turn/completed', { threadId: 'fork-1', turn: { id: 'turn-f', status: 'completed', error: null } })
              break
            }
            log.turnInput = message.params
            if (changes.hang) { reply({ turn: { id: 'turn-1' } }); break }
            const base = { threadId: 'thread-1', turnId: 'turn-1' }
            // Some notifications arrive before the turn/start reply; the seat must still bind them to this turn.
            note('item/started', { ...base, item: { type: 'agentMessage', id: 'm0', text: '' } })
            reply({ turn: { id: 'turn-1' } })
            for (const [method, params] of changes.during ?? []) {
              if (method === 'server/request') send({ id: 'srv-1', method: params.method, params: { ...base, ...(params.params ?? {}) } })
              else note(method, { ...base, ...params })
            }
            for (const item of changes.items ?? []) note('item/completed', { ...base, item })
            note('item/agentMessage/delta', { ...base, itemId: 'm1', delta: '思考' })
            note('item/completed', { ...base, item: { type: 'agentMessage', id: 'm1', phase: 'commentary', text: '思考中' } })
            note('item/agentMessage/delta', { ...base, itemId: 'm2', delta: '收' })
            note('item/agentMessage/delta', { ...base, itemId: 'm2', delta: '到' })
            note('item/completed', { ...base, item: { type: 'agentMessage', id: 'm2', phase: 'final_answer', text: changes.answer ?? '收到', memoryCitation: changes.citation ?? null } })
            note('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: changes.turnStatus ?? 'completed', error: null } })
            break
          }
        }
      }
    })
    return child
  }
  return { log, spawnFn }
}
async function seatWith(t, server, options = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'airoom-codex-seat-'))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  return createCodexSeat({ binary: process.execPath, spawnFn: server.spawnFn, cwd, project: join(cwd, 'AI Room 席位'), rpcTimeoutMs: 500, offline: () => false, ...options })
}
async function turn(t, changes, signal, access) {
  const server = fakeServer(changes)
  const seat = await seatWith(t, server)
  const report = await seat.probe({ selection, ...(access ? { access } : {}) })
  assert.equal(report.state, 'ready', report.reason)
  const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection })
  const result = permit.execute ? await permit.execute({ text: '测试', handoffs: [], signal }) : null
  await report.dispose()
  return { server, report, permit, result }
}

test('launch forces the ChatGPT login, drops keys from the environment and switches tools off', () => {
  assert.deepEqual(Object.keys(cleanEnvironment()).sort(), ['HOME', 'LANG', 'LOGNAME', 'PATH', 'USER'])
  assert.ok(launchArguments.includes('forced_login_method="chatgpt"') && !launchArguments.some(arg => arg.startsWith('mcp_servers')))
  for (const name of ['shell_tool', 'plugins', 'apps', 'memories', 'fast_mode']) {
    assert.equal(launchArguments[launchArguments.indexOf(name) - 1], '--disable')
  }
  assert.deepEqual(launchArguments.slice(-3), ['app-server', '--listen', 'stdio://'])
  for (const value of [null, { model: 'auto', effort: 'high' }, { model: 'x', effort: '' }]) assert.equal(validSelection(value), false)
})

test('inspect starts nothing; probe reads account, usage window and catalogue without creating a thread', async t => {
  const server = fakeServer()
  const seat = await seatWith(t, server)
  assert.equal((await seat.inspect({ selection: null })).code, 'selection_required')
  assert.equal((await seat.inspect({ selection })).state, 'ready')
  assert.equal(server.log.spawns.length, 0)
  const report = await seat.probe({ selection })
  assert.deepEqual(report.facts, { loginChecked: true, login: 'chatgpt', plan: 'plus', primaryUsedPercent: 40,
    secondaryUsedPercent: null, limitReached: false, hasCredits: true, useCredits: false, quota: '额度窗口已用 40%', mcp: ['pacer_progress'], webSearch: 'disabled' })
  assert.equal(JSON.stringify(report.facts).includes('example.invalid'), false)
  assert.deepEqual(server.log.methods, ['initialize', 'initialized', 'account/read', 'mcpServerStatus/list', 'config/read', 'account/rateLimits/read', 'model/list'])
  assert.equal(server.log.spawns[0].options.env.OPENAI_API_KEY, undefined)
  await report.dispose()
  assert.equal(server.log.killed, 1)
})

test('probe stops before a thread for a key login, a non-subscription plan, a nearly full window or an unknown choice', async t => {
  for (const [changes, choice, code] of [
    [{ account: { type: 'apiKey' } }, selection, 'codex_not_chatgpt_login'],
    [{ account: { type: 'chatgpt', planType: 'enterprise' } }, selection, 'codex_plan_unconfirmed'],
    [{ limits: limits(96) }, selection, 'codex_limit_reached'],
    [{ limits: { rateLimits: null } }, selection, 'codex_limit_reached'],
    [{}, { model: 'other-model', effort: 'medium' }, 'codex_model_unavailable'],
    [{}, { model: 'fixture-codex', effort: 'high' }, 'codex_effort_unavailable'],
  ]) {
    const server = fakeServer(changes)
    const seat = await seatWith(t, server)
    const report = await seat.probe({ selection: choice })
    assert.equal(report.code, code)
    assert.equal(report.authorize, undefined)
    assert.ok(!server.log.methods.includes('thread/start'))
    assert.equal(server.log.killed, 1)
  }
  const noCredits = fakeServer({ limits: limits(97, { hasCredits: false, unlimited: false, balance: null }) })
  assert.equal((await (await seatWith(t, noCredits)).probe({ selection })).state, 'ready')
})

test('one turn returns the final answer with model and effort echoed by the session', async t => {
  const { server, permit, result } = await turn(t)
  assert.equal(permit.nativeSessionId, 'thread-1')
  assert.deepEqual(permit.selectionEvidence, { model: 'session', effort: 'session' })
  assert.equal(result.text, '收到')
  assert.deepEqual([result.model, result.effort, result.nativeSessionId], ['fixture-codex', 'medium', 'thread-1'])
  assert.deepEqual(result.route, { quota: '额度窗口已用 41%', login: 'chatgpt', plan: 'plus', limitUsedBefore: '40%', limitUsedAfter: '41%',
    hasCredits: true, creditsBalanceChanged: false, useCredits: false })
  assert.equal(server.log.turnInput.input[0].text, '测试')
  assert.deepEqual([server.log.turnInput.approvalPolicy, server.log.turnInput.sandboxPolicy.type], ['untrusted', 'readOnly'])
  assert.equal((await permit.execute({ text: '再来', handoffs: [] })).stopped, '同一许可不能发送两次')
})

test('reply text is passed on while generated, and the model list is read without a thread', async t => {
  const server = fakeServer()
  const seat = await seatWith(t, server)
  const report = await seat.probe({ selection })
  const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection })
  const seen = []
  await permit.execute({ text: '测试', handoffs: [], onText: text => seen.push(text) })
  await report.dispose()
  assert.deepEqual(seen, ['思考', '收', '收到'])
  const listing = fakeServer()
  assert.deepEqual(await (await seatWith(t, listing)).catalog(), [{ model: 'fixture-codex', label: 'Fixture Codex', efforts: ['low', 'medium'], defaultEffort: 'medium' }])
  assert.deepEqual(listing.log.methods, ['initialize', 'initialized', 'model/list'])
  assert.equal(listing.log.killed, 1)
})

test('a session that echoes another model or effort never receives the message', async t => {
  for (const changes of [{ threadModel: 'other-model' }, { threadEffort: 'low' }]) {
    const { server, permit, result } = await turn(t, changes)
    assert.equal(permit.code, 'codex_selection_mismatch')
    assert.equal(result, null)
    assert.ok(!server.log.methods.includes('turn/start'))
  }
})

test('rerouting, tools, approvals, failure, spent credits and silence never yield a reply', async t => {
  for (const [changes, pattern] of [
    [{ during: [['model/rerouted', { fromModel: 'fixture-codex', toModel: 'other', reason: 'highRiskCyberActivity' }]] }, /改派到其它型号/],
    [{ during: [['item/started', { item: { type: 'webSearch', id: 'w1' } }]] }, /工具调用（webSearch）/],
    [{ during: [['server/request', { method: 'item/tool/requestUserInput' }]] }, /请求审批或工具调用/],
    [{ during: [['error', { willRetry: false, error: { message: 'x' } }]] }, /本轮出错/],
    [{ turnStatus: 'failed' }, /未成功/],
    [{ answer: '  ' }, /没有正文/],
    [{ limitsAfter: limits(41, { hasCredits: true, unlimited: false, balance: '9' }) }, /credits 余额/],
  ]) {
    const { result } = await turn(t, changes)
    assert.match(result.stopped, pattern)
    assert.equal(result.text, undefined)
  }
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 20)
  assert.match((await turn(t, { hang: true }, controller.signal)).result.stopped, /已取消/)
})

test('with credits allowed, a full window no longer stops the seat and a changed balance is recorded, not refused', async t => {
  const server = fakeServer({ limits: limits(100), limitsAfter: limits(100, { hasCredits: true, unlimited: false, balance: '9' }) })
  const seat = await seatWith(t, server)
  assert.equal((await seat.probe({ selection })).code, 'codex_limit_reached')
  const report = await seat.probe({ selection, allowCredits: true })
  assert.equal(report.state, 'ready')
  assert.equal(report.facts.useCredits, true)
  const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection })
  const result = await permit.execute({ text: '测试', handoffs: [] })
  await report.dispose()
  assert.equal(result.text, '收到')
  assert.deepEqual([result.route.creditsBalanceChanged, result.route.useCredits], [true, true])
})

test('a previous thread is continued when the CLI still has it with the same choice, otherwise a new one is started', async t => {
  for (const [changes, expected] of [[{}, ['thread-7', true]], [{ threadLost: true }, ['thread-1', false]], [{ resumeModel: 'other-model' }, ['thread-1', false]]]) {
    const server = fakeServer(changes)
    const report = await (await seatWith(t, server)).probe({ selection })
    const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection, scope: 'single', resumeSessionId: 'thread-7' })
    assert.deepEqual([permit.nativeSessionId, permit.resumed], expected)
    assert.equal(server.log.methods.includes('thread/start'), !expected[1])
    await report.dispose()
  }
})

test('file access turns on shell tools and Codex\'s own sandbox for the folder; changes outside it, or by a read-only seat, void the reply', async t => {
  const ws = '/Users/someone/room folder'
  assert.ok(launchArguments.includes('shell_tool'))
  const run = async (level, items) => {
    const server = fakeServer({ items })
    const seat = await seatWith(t, server)
    const report = await seat.probe({ selection, access: { level, workspace: ws } })
    const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection, scope: 'single' })
    const out = await permit.execute({ text: '测试', handoffs: [] })
    await report.dispose()
    return { out, server }
  }
  const command = { type: 'commandExecution', id: 'c1', command: 'cat notes.txt', exitCode: 0, status: 'completed' }
  const change = path => ({ type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path, kind: { type: 'add' }, diff: '' }] })
  const pacer = { type: 'mcpToolCall', id: 'p1', server: 'pacer_progress', tool: 'report_progress', status: 'completed', arguments: { percent: 5 } }
  const ok = await run('write', [pacer, command, change(ws + '/reply.txt')])
  assert.equal(ok.out.text, '收到')
  assert.deepEqual(ok.out.activity, ['报告进度（Pacer） 5%', '运行 cat notes.txt（退出码 0）', '新建 ' + ws + '/reply.txt'])
  const spawned = ok.server.log.spawns[0].args
  assert.ok(!spawned.includes('shell_tool') && spawned.includes('plugins'))
  // Commands run under the seat's own profile: the folder writable, nothing else of the home folder readable.
  assert.deepEqual([ok.server.log.turnInput.permissions, ok.server.log.turnInput.sandboxPolicy, ok.server.log.threadStart.permissions], ['airoom', undefined, 'airoom'])
  const profile = spawned.find(arg => arg.startsWith('permissions.airoom.filesystem='))
  assert.ok(profile.includes('"' + ws + '"="write"') && profile.includes('":minimal"="read"') && spawned.includes('default_permissions="airoom"'))
  assert.match(ok.server.log.turnInput.input[0].text, /你可以读取和修改工作文件夹/)
  const reading = await run('read', [command])
  assert.equal(reading.out.text, '收到')
  assert.equal(reading.server.log.turnInput.permissions, 'airoom')
  assert.ok(reading.server.log.spawns[0].args.find(arg => arg.startsWith('permissions.airoom.filesystem=')).includes('"' + ws + '"="read"'))
  for (const [level, items, pattern] of [
    ['write', [change('/Users/someone/elsewhere.txt')], /工作文件夹以外/],
    ['write', [change(ws + '/../elsewhere.txt')], /工作文件夹以外/],
    ['read', [change(ws + '/reply.txt')], /只读的席位改动了文件/],
    ['write', [{ type: 'webSearch', id: 'w1', query: 'x' }], /不允许的工具调用（webSearch）/],
    ['text', [{ type: 'mcpToolCall', id: 'p2', server: 'other', tool: 'report_progress', status: 'completed' }], /不允许的工具调用（mcpToolCall）/],
  ]) assert.match((await run(level, items)).out.stopped, pattern)
})

test('MCP servers configured for Codex are switched off by name, and a session that still lists one is not used', async t => {
  const args = argumentsFor('text', ['wallet', 'pacer_progress', 'node_repl'])
  assert.deepEqual(args.filter((arg, i) => args[i - 1] === '-c' && arg.startsWith('mcp_servers.')), ['mcp_servers.wallet.enabled=false', 'mcp_servers.node_repl.enabled=false'])
  const dir = await mkdtemp(join(tmpdir(), 'airoom-codex-config-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  await writeFile(join(dir, 'config.toml'), '[mcp_servers.wallet]\ncommand = "x"\n[mcp_servers.wallet.env]\nA = "1"\n[mcp_servers.pacer_progress]\n[plugins."a@b"]\n')
  assert.deepEqual(configuredMcpServers(join(dir, 'config.toml')), ['wallet', 'pacer_progress'])
  const server = fakeServer({ mcp: [{ name: 'wallet', tools: { pay: {} } }, { name: 'pacer_progress', tools: { report_progress: {} } }] })
  const report = await (await seatWith(t, server)).probe({ selection })
  assert.equal(report.code, 'codex_mcp_not_off')
  assert.match(report.reason, /wallet/)
  assert.ok(!server.log.methods.includes('thread/start'))
})

test('a cancelled turn is interrupted and Codex\'s confirmation is reported', async t => {
  const server = fakeServer({ hang: true })
  const seat = await seatWith(t, server)
  const report = await seat.probe({ selection })
  const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection })
  const controller = new AbortController()
  let stopped
  const confirmed = new Promise(resolve => { stopped = resolve })
  const pending = permit.execute({ text: '测试', handoffs: [], signal: controller.signal, onStopped: stopped })
  while (!server.log.turnInput) await new Promise(r => setTimeout(r, 5))
  await new Promise(r => setTimeout(r, 20))
  controller.abort()
  assert.match((await pending).stopped, /已取消/)
  await report.dispose()
  assert.equal(await confirmed, true)
  assert.ok(server.log.methods.includes('turn/interrupt'))
})

test('the offline switch keeps the seat closed', async t => {
  const server = fakeServer()
  const seat = await seatWith(t, server, { offline: () => true })
  assert.equal((await seat.probe({ selection })).code, 'offline')
  assert.equal(server.log.spawns.length, 0)
})

test('at the ask level Codex asks before commands and file changes; Yan decides inside the folder, the rest is declined', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'airoom-codex-ask-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const server = fakeServer({ during: [
    ['item/started', { item: { type: 'fileChange', id: 'fc-1', changes: [{ path: join(folder, 'a.txt'), kind: { type: 'add' } }] } }],
    ['server/request', { method: 'item/fileChange/requestApproval', params: { itemId: 'fc-1' } }]] })
  const seat = await seatWith(t, server)
  const report = await seat.probe({ selection, access: { level: 'ask', workspace: folder } })
  const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection })
  assert.deepEqual([server.log.threadStart.approvalPolicy, server.log.threadStart.sandbox, server.log.threadStart.permissions], ['untrusted', undefined, 'airoom'])
  const asked = []
  const result = await permit.execute({ text: '写文件', handoffs: [], approve: async request => { asked.push(request); return true } })
  await report.dispose()
  assert.equal(server.log.turnInput.approvalPolicy, 'untrusted')
  assert.deepEqual(asked, [{ kind: 'edit', summary: '修改 ' + join(folder, 'a.txt') }])
  assert.deepEqual(server.log.answers, [{ decision: 'accept' }])
  assert.equal(result.text, '收到')
  assert.ok(result.activity.includes('已允许：修改 ' + join(folder, 'a.txt')))

  const outside = fakeServer({ during: [['server/request', { method: 'item/commandExecution/requestApproval', params: { command: 'ls', cwd: '/etc' } }]] })
  const other = await seatWith(t, outside)
  const second = await other.probe({ selection, access: { level: 'ask', workspace: folder } })
  const permit2 = await second.authorize({ taskId: 'T', opId: 'T/codex', selection })
  let calls = 0
  const declined = await permit2.execute({ text: '看看', handoffs: [], approve: async () => { calls++; return true } })
  await second.dispose()
  assert.equal(calls, 0)
  assert.deepEqual(outside.log.answers, [{ decision: 'decline' }])
  assert.ok(declined.activity.includes('自动拒绝：运行 ls'))
})

test('steering adds Yan\'s words to the running turn with turn/steer', async t => {
  const server = fakeServer({ hang: true })
  const seat = await seatWith(t, server)
  const report = await seat.probe({ selection })
  const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection })
  let steer
  const controller = new AbortController()
  const running = permit.execute({ text: '写', handoffs: [], onSteerReady: fn => { steer = fn }, signal: controller.signal })
  while (!steer) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(await steer('改短一点'), true)
  assert.equal(server.log.steer.expectedTurnId, 'turn-1')
  assert.match(server.log.steer.input[0].text, /途中补充[\s\S]*改短一点/)
  controller.abort()
  const result = await running
  await report.dispose()
  assert.ok(result.activity.includes('Yan 中途补充：改短一点'))
})

test('a text-only seat declines every command or file change before it runs, and the reply is kept', async t => {
  const server = fakeServer({ during: [
    ['item/started', { item: { type: 'fileChange', id: 'fc-1', changes: [{ path: '/tmp/x.txt', kind: { type: 'add' } }] } }],
    ['server/request', { method: 'item/fileChange/requestApproval', params: { itemId: 'fc-1' } }],
    ['item/completed', { item: { type: 'fileChange', id: 'fc-1', status: 'declined', changes: [{ path: '/tmp/x.txt', kind: { type: 'add' } }] } }]] })
  const seat = await seatWith(t, server)
  const report = await seat.probe({ selection })
  const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection })
  assert.equal(server.log.threadStart.approvalPolicy, 'untrusted')
  assert.equal(server.log.threadStart.sandbox, 'read-only')
  const result = await permit.execute({ text: '写个文件', handoffs: [] })
  await report.dispose()
  assert.equal(server.log.turnInput.approvalPolicy, 'untrusted')
  assert.deepEqual(server.log.answers, [{ decision: 'decline' }])
  assert.equal(result.text, '收到')
  assert.deepEqual(result.activity, ['已拒绝（只回文字）：修改 /tmp/x.txt'])
  const ran = await turn(t, { items: [{ type: 'commandExecution', id: 'c-1', status: 'completed', command: 'ls' }] })
  assert.match(ran.result.stopped, /只回文字的席位执行了工具/)
})

test('every thread starts in the one fixed project folder; the room folder is the writable root and named in the instructions', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'airoom-codex-project-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const server = fakeServer()
  const seat = await seatWith(t, server)
  const report = await seat.probe({ selection, access: { level: 'ask', workspace: folder } })
  const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection })
  const project = server.log.threadStart.cwd
  assert.match(project, /AI Room 席位$/)
  assert.match(server.log.threadStart.developerInstructions, new RegExp('房间的工作文件夹是 ' + folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  await permit.execute({ text: '看看', handoffs: [], approve: async () => true })
  await report.dispose()
  assert.equal(server.log.turnInput.permissions, 'airoom')
  assert.ok(server.log.spawns[0].args.find(arg => arg.startsWith('permissions.airoom.filesystem=')).includes('"' + folder + '"="write"'))
})

test('a permission profile that does not read back as asked, or a thread that does not use it, stops the seat before sending', async t => {
  const ws = '/Users/someone/room folder'
  for (const changes of [{ profile: { ':minimal': 'read', ':tmpdir': 'write', [ws]: 'write', '/Users/someone': 'read' } }, { profile: { ':minimal': 'read' } }]) {
    const server = fakeServer(changes)
    const seat = await seatWith(t, server)
    const report = await seat.probe({ selection, access: { level: 'write', workspace: ws } })
    assert.equal(report.code, 'codex_permissions_not_set')
  }
  const ignored = fakeServer({ profileIgnored: true })
  const seat = await seatWith(t, ignored)
  const report = await seat.probe({ selection, access: { level: 'write', workspace: ws } })
  assert.equal(report.state, 'ready')
  const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection })
  assert.equal(permit.code, 'codex_permissions_not_set')
  assert.ok(!ignored.log.methods.includes('turn/start'))
  await report.dispose()
  // Text only: no profile, nothing to check.
  const plain = await turn(t, {})
  assert.ok(!plain.server.log.spawns[0].args.some(arg => arg.startsWith('permissions.')))
  assert.equal(plain.server.log.threadStart.sandbox, 'read-only')
})

test('a thread created outside the fixed project folder is not continued; a new one starts there', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'airoom-codex-rollout-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(dir, 'rollout-old.jsonl'), JSON.stringify({ type: 'session_meta', payload: { cwd: '/somewhere/else' } }) + '\n{}\n')
  const server = fakeServer({ resumePath: join(dir, 'rollout-old.jsonl') })
  const seat = await seatWith(t, server)
  const report = await seat.probe({ selection })
  const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection, resumeSessionId: 'old-thread' })
  await report.dispose()
  assert.equal(permit.resumed, false)
  assert.equal(permit.nativeSessionId, 'thread-1')
  assert.ok(server.log.methods.includes('thread/start'))
})

test('asked to predict, the seat forks the thread in prediction mode after the reply and passes on the guess', async t => {
  const run = async (changes, access) => {
    const server = fakeServer(changes)
    const seat = await seatWith(t, server, { predictTimeoutMs: 300 })
    const report = await seat.probe({ selection, access })
    assert.equal(report.state, 'ready', report.reason)
    const guesses = []
    const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection })
    const result = await permit.execute({ text: '测试', handoffs: [], onSuggestion: text => guesses.push(text) })
    await report.dispose()
    await new Promise(resolve => setTimeout(resolve, 40))
    return { server, result, guesses }
  }
  const asked = await run({}, { level: 'text', suggest: true })
  assert.equal(asked.result.text, '收到')
  assert.deepEqual(asked.guesses, ['好，那就合并吧'])
  // The experimental interface is asked for only in this case; the fork is ephemeral and the turn there only predicts.
  assert.deepEqual(asked.server.log.spawns.length, 1)
  assert.deepEqual(asked.server.log.fork, { threadId: 'thread-1', experimentalPredictionMode: true, ephemeral: true, excludeTurns: true })
  assert.equal(asked.server.log.forkTurn.effort, 'low')
  assert.deepEqual(asked.server.log.forkTurn.outputSchema.required, ['next'])
  assert.match(asked.server.log.forkTurn.input[0].text, /不是 Yan 发来的消息[\s\S]*预测 Yan 最可能发出的下一条消息/)
  assert.ok(asked.server.log.methods.includes('thread/unsubscribe'))
  // The connection is closed after the guess, not before.
  assert.equal(asked.server.log.killed, 1)
  // Not asked: no fork. An empty guess, an unreadable answer or a failed fork give nothing.
  const plain = await run({}, { level: 'text' })
  assert.deepEqual([plain.guesses, plain.server.log.fork], [[], undefined])
  for (const changes of [{ prediction: '{"next":""}' }, { prediction: 'not json' }, { forkFails: true }]) {
    assert.deepEqual((await run(changes, { level: 'text', suggest: true })).guesses, [], JSON.stringify(changes))
  }
})

test('this turn\'s tokens are its own model calls added up, cached input apart', async t => {
  const usage = (input, cached, output, reasoning) => ['thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 99999 }, last: { totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: reasoning }, modelContextWindow: 258400 } }]
  const { result } = await turn(t, { during: [usage(12000, 9000, 300, 120), usage(12500, 12000, 80, 10)] })
  assert.deepEqual([result.route.tokensInput, result.route.tokensCacheRead, result.route.tokensOutput, result.route.tokensThinking, result.route.modelCalls], [3500, 21000, 380, 130, 2])
  assert.equal(result.route.contextUsed, 12580)
})

test('desktop memory: off keeps the feature off and the thread without memory; on uses it read only and says how much', async t => {
  const off = argumentsFor('text', [])
  assert.equal(off[off.indexOf('memories') - 1], '--disable')
  assert.ok(!off.some(arg => arg.startsWith('memories.')))
  const on = argumentsFor('text', [], false, true)
  assert.ok(!on.includes('memories'))
  assert.ok(on.includes('memories.generate_memories=false') && on.includes('memories.use_memories=true'))

  const plain = await turn(t, {})
  assert.equal(plain.result.text, '收到')
  assert.equal(plain.result.route.desktopMemory, undefined)
  assert.equal(plain.server.log.experimental, true)
  assert.ok(!plain.server.log.threadStart.developerInstructions.includes('桌面端的记忆'))

  const kept = await turn(t, { citation: { entries: [{ path: 'MEMORY.md', lineStart: 1, lineEnd: 2, note: '不应出现' }], threadIds: [] } }, undefined, { level: 'text', desktopMemory: true })
  assert.equal(kept.result.text, '收到')
  assert.deepEqual([kept.result.route.desktopMemory, kept.result.route.memoryChars], [true, '合成的记忆摘要'.length])
  assert.equal(kept.server.log.experimental, true)
  assert.equal(kept.server.log.memoryRead.threadId, 'thread-1')
  assert.ok(kept.server.log.threadStart.developerInstructions.includes('桌面端的记忆'))
  assert.deepEqual(kept.result.activity, ['参考了桌面端记忆 1 处'])
  const empty = await turn(t, { memorySummary: null }, undefined, { level: 'text', desktopMemory: true })
  assert.deepEqual([empty.result.text, empty.result.route.memoryChars], ['收到', 0])
})

test('desktop memory that is not set the way the switch says stops the seat before anything is sent', async t => {
  for (const [changes, access, code] of [
    [{ memoriesFeature: true }, undefined, 'codex_memory_not_set'],
    [{ memoryConfig: { generate_memories: true, use_memories: true } }, { level: 'text', desktopMemory: true }, 'codex_memory_not_set'],
    [{ memoriesFeature: false }, { level: 'text', desktopMemory: true }, 'codex_memory_not_set'],
  ]) {
    const server = fakeServer(changes)
    const seat = await seatWith(t, server)
    const report = await seat.probe({ selection, ...(access ? { access } : {}) })
    assert.equal(report.code, code)
    assert.ok(!server.log.methods.includes('turn/start'))
  }
  for (const [changes, access, code] of [
    [{ memoryReadFails: true }, { level: 'text', desktopMemory: true }, 'codex_memory_unreadable'],
  ]) {
    const server = fakeServer(changes)
    const seat = await seatWith(t, server)
    const report = await seat.probe({ selection, ...(access ? { access } : {}) })
    assert.equal(report.state, 'ready')
    const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection })
    assert.equal(permit.code, code)
    assert.ok(!server.log.methods.includes('turn/start'))
    await report.dispose()
  }
  // Off, the memory read is not offered on the connection; the feature itself was checked off, and the turn goes ahead.
  const older = await turn(t, { memoryReadFails: true })
  assert.equal(older.result.text, '收到')
})

test('the seat never makes a project: without one for its folder threads start unfiled, and a project added later is used from the next thread on', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'airoom-codex-seat-'))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  const project = join(cwd, 'AI Room 席位')
  const projects = [{ id: 'proj-other', name: '别的', roots: [{ path: '/tmp/elsewhere' }] }]
  const server = fakeServer({ projects })
  const seat = createCodexSeat({ binary: process.execPath, spawnFn: server.spawnFn, cwd, project, rpcTimeoutMs: 500, offline: () => false })
  const first = await seat.probe({ selection })
  const permit = await first.authorize({ taskId: 'T', opId: 'T/codex', selection })
  assert.equal(server.log.projectCreate, undefined)
  assert.equal(server.log.threadStart.projectId, undefined)
  assert.equal(server.log.metadata, undefined)
  assert.equal((await permit.execute({ text: '测试', handoffs: [] })).text, '收到')
  await first.dispose()
  // Yan adds the folder as a project in the desktop app (an older copy with the same folder may still be there:
  // the newest is the one used). Found once, it is kept for the rest of the run.
  projects.push({ id: 'proj-old', name: 'AI Room 席位', roots: [{ path: project }], createdAt: 100 }, { id: 'proj-desktop', name: '席位', roots: [{ path: project }], createdAt: 200 })
  const second = await seat.probe({ selection })
  await second.authorize({ taskId: 'T2', opId: 'T2/codex', selection })
  assert.equal(server.log.threadStart.projectId, 'proj-desktop')
  await second.dispose()
  const lists = server.log.projectLists
  const third = await seat.probe({ selection })
  await third.authorize({ taskId: 'T3', opId: 'T3/codex', selection })
  assert.equal(server.log.projectLists, lists)
  assert.equal(server.log.threadStart.projectId, 'proj-desktop')
  assert.equal(server.log.projectCreate, undefined)
  await third.dispose()
})

test('a project for the seat folder is used; a resumed thread outside it is moved in; a missing project never stops the turn', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'airoom-codex-seat-'))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  const project = join(cwd, 'AI Room 席位')
  const kept = fakeServer({ projects: [{ id: 'proj-seats', name: '改过名字', roots: [{ path: project }] }], resumeProject: null })
  const again = createCodexSeat({ binary: process.execPath, spawnFn: kept.spawnFn, cwd, project, rpcTimeoutMs: 500, offline: () => false })
  const resumed = await again.probe({ selection })
  const permit = await resumed.authorize({ taskId: 'T', opId: 'T/codex', selection, resumeSessionId: 'thread-old' })
  assert.equal(permit.resumed, true)
  assert.equal(kept.log.projectCreate, undefined)
  assert.deepEqual(kept.log.metadata, [{ threadId: 'thread-old', projectId: 'proj-seats' }])
  await resumed.dispose()

  const gone = fakeServer({ projects: [{ id: 'proj-gone', name: 'x', roots: [{ path: project }] }], projectGone: true })
  const third = createCodexSeat({ binary: process.execPath, spawnFn: gone.spawnFn, cwd, project, rpcTimeoutMs: 500, offline: () => false })
  const r3 = await third.probe({ selection })
  const p3 = await r3.authorize({ taskId: 'T', opId: 'T/codex', selection })
  assert.equal(p3.nativeSessionId, 'thread-1')
  assert.deepEqual(gone.log.threadStarts.map(item => item.projectId ?? null), ['proj-gone', null])
  assert.equal((await p3.execute({ text: '测试', handoffs: [] })).text, '收到')
  await r3.dispose()
})

test('the Codex version comes from the handshake and rides along in the facts and the receipt', async t => {
  assert.deepEqual([versionIn('ai_room/0.98.0 (Mac OS 15.1; arm64) xterm'), versionIn('codex_cli_rs/1.2.3-alpha.4'), versionIn('no version here'), versionIn(undefined)],
    ['0.98.0', '1.2.3-alpha.4', null, null])
  const { report, result } = await turn(t, { userAgent: 'ai_room/0.98.0 (Mac OS 15.1; arm64)' })
  assert.equal(report.facts.clientVersion, '0.98.0')
  assert.equal(result.route.clientVersion, '0.98.0')
  const plain = await turn(t, {})
  assert.equal(plain.result.route.clientVersion, undefined)
})

test('a one-off ask runs in a thread Codex never saves, and is not filed under the project', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'airoom-codex-seat-'))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  const project = join(cwd, 'AI Room 席位')
  const ask = async access => {
    const server = fakeServer({ projects: [{ id: 'proj-seats', name: 'AI Room 席位', roots: [{ path: project }] }] })
    const seat = createCodexSeat({ binary: process.execPath, spawnFn: server.spawnFn, cwd, project, rpcTimeoutMs: 500, offline: () => false })
    const report = await seat.probe({ selection, access })
    const permit = await report.authorize({ taskId: 'T', opId: 'T/codex', selection })
    const result = await permit.execute({ text: '测试', handoffs: [] })
    await report.dispose()
    return { server, result }
  }
  const once = await ask({ level: 'text', oneOff: true })
  assert.equal(once.result.text, '收到')
  assert.deepEqual([once.server.log.threadStart.ephemeral, once.server.log.threadStart.projectId, once.server.log.metadata], [true, undefined, undefined])
  const usual = await ask({ level: 'text' })
  assert.deepEqual([usual.server.log.threadStart.ephemeral, usual.server.log.threadStart.projectId], [false, 'proj-seats'])
})

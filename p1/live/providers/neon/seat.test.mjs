import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanEnvironment, createNeonSeat, launchArguments, preparePrivateHome, quotaFrom, spentBetween, userMessage, validSelection } from './seat.mjs'

// A stand-in for agy's stream-json mode, in the shape version 1.5.21 printed for one real turn. Synthetic values only.
const selection = { model: 'gemini-4-neon-high', effort: 'high' }
function fakeAgy(changes = {}) {
  const log = { spawns: [], inputs: [], killed: 0 }
  const spawnFn = (binary, args, options) => {
    const child = new EventEmitter()
    log.spawns.push({ binary, args, options })
    ;(log.children ??= []).push(child)
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    const exit = code => { if (child.exitCode !== null) return; child.exitCode = code; child.stdout.end(); setImmediate(() => child.emit('close', code)) }
    child.kill = () => { if (child.exitCode === null) { log.killed++; exit(143) } }
    const send = frame => { if (child.exitCode === null) child.stdout.write(JSON.stringify(frame) + '\n') }
    const asked = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : null
    const conversation = asked ?? 'conversation-1'
    setImmediate(() => {
      if (changes.noInit || (asked && changes.lost)) return exit(1)
      send({ event: 'init', conversation_id: conversation, init: { model: changes.initModel ?? args[args.indexOf('--model') + 1],
        cwd: options.cwd, tools: ['run_command', 'finish'], permission_mode: 'request-review' } })
    })
    let buffer = ''
    child.stdin.on('data', chunk => {
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        log.inputs.push(JSON.parse(buffer.slice(0, end)))
        buffer = buffer.slice(end + 1)
        if (changes.hang) continue
        const step = body => send({ event: 'step_update', step_update: { conversation_id: changes.otherConversation ?? conversation, ...body } })
        step({ step_index: 0, state: 'DONE', step_type: 'user_input' })
        for (const extra of changes.stepsFor?.(log.inputs.at(-1)) ?? changes.steps ?? []) step(extra)
        step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '收' })
        step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '到' })
        step({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '\n' })
        send({ event: 'result', result: { conversation_id: conversation, status: 'SUCCESS', response: '收到\n', num_turns: 1, ...changes.result } })
      }
    })
    return child
  }
  return { log, spawnFn }
}
async function seatWith(t, double, options = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'airoom-neon-seat-'))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  return { cwd, seat: createNeonSeat({ binary: process.execPath, spawnFn: double.spawnFn, cwd, startTimeoutMs: 500, offline: () => false, settleMs: 0, ...options }) }
}
async function turn(t, changes, signal) {
  const double = fakeAgy(changes)
  const { seat } = await seatWith(t, double)
  const report = await seat.probe({ selection })
  assert.equal(report.state, 'ready', report.reason)
  const permit = await report.authorize({ taskId: 'T', opId: 'T/neon', selection })
  const result = await permit.execute({ text: '测试', handoffs: [], signal })
  await report.dispose()
  return { double, report, permit, result }
}

test('launch states model, effort and the credits setting, with a whitelisted environment', () => {
  assert.deepEqual(Object.keys(cleanEnvironment()).sort(), ['HOME', 'LANG', 'LOGNAME', 'PATH', 'USER'])
  const args = launchArguments({ selection })
  for (const [flag, value] of [['--model', 'gemini-4-neon-high'], ['--effort', 'high'], ['--input-format', 'stream-json'],
    ['--output-format', 'stream-json'], ['--settings', '{"useG1Credits":false,"permissions":{"allow":["mcp(codex-pacer_pacer_progress/report_progress)"]}}']]) assert.equal(args[args.indexOf(flag) + 1], value)
  assert.ok(args.includes('--sandbox') && !args.includes('--dangerously-skip-permissions') && !args.includes('--print'))
  assert.equal(JSON.parse(launchArguments({ selection, useCredits: true }).at(-1)).useG1Credits, true)
  assert.equal(JSON.parse(launchArguments({ selection, useCredits: 'yes' }).at(-1)).useG1Credits, false)
  assert.deepEqual(JSON.parse(userMessage('你好')), { event: 'user', message: { role: 'user', content: [{ type: 'text', text: '你好' }] } })
})

test('a choice needs a full model ID whose tier matches the effort', () => {
  assert.ok(validSelection(selection))
  for (const value of [null, { model: 'gemini-4-neon', effort: 'high' }, { model: 'gemini-4-neon-high', effort: 'low' },
    { model: 'neon', effort: 'high' }, { model: 'gemini-4-neon-high', effort: 'auto' }]) assert.equal(validSelection(value), false)
})

test('inspect starts nothing; probe waits for the start-up report and writes no message', async t => {
  const double = fakeAgy()
  const { seat, cwd } = await seatWith(t, double)
  assert.equal((await seat.inspect({ selection: null })).code, 'selection_required')
  assert.equal((await seat.inspect({ selection })).state, 'ready')
  assert.equal(double.log.spawns.length, 0)
  const report = await seat.probe({ selection })
  assert.deepEqual(report.facts, { loginChecked: true, model: 'gemini-4-neon-high', permissionMode: 'request-review', useCredits: false, resumed: false, quota: null, access: 'text', web: false })
  assert.equal(double.log.inputs.length, 0)
  assert.equal(double.log.spawns[0].options.env.GEMINI_API_KEY, undefined)
  // agy runs with the seat's private home, where only ~/Library is linked back for the sign-in.
  const home = double.log.spawns[0].options.env.HOME
  assert.equal(home, join(cwd, 'home'))
  assert.equal(await readlink(join(home, 'Library')), join(homedir(), 'Library'))
  assert.deepEqual((await readdir(join(home, '.gemini'))).sort(), ['config'])
  // Only the Pacer plugin may be linked in, and only when it is installed.
  for (const name of await readdir(join(home, '.gemini', 'config', 'plugins'))) assert.equal(name, 'codex-pacer')
  await report.dispose()
  assert.equal(double.log.killed, 1)
})

test('probe stops when agy gives no start-up report or starts another model', async t => {
  for (const [changes, code] of [[{ noInit: true }, 'neon_start_failed'], [{ initModel: 'gemini-4-carbon-high' }, 'neon_selection_mismatch']]) {
    const double = fakeAgy(changes)
    const report = await (await seatWith(t, double)).seat.probe({ selection })
    assert.equal(report.code, code)
    assert.equal(report.authorize, undefined)
    assert.equal(double.log.inputs.length, 0)
  }
})

test('one turn returns the reply bound to the conversation agy opened', async t => {
  const { double, permit, result } = await turn(t)
  assert.equal(permit.nativeSessionId, 'conversation-1')
  assert.equal(result.text, '收到')
  assert.deepEqual([result.model, result.effort], ['gemini-4-neon-high', 'high'])
  assert.deepEqual(result.selectionEvidence, { model: 'session', effort: 'session' })
  assert.deepEqual(result.route, { login: 'google', useCredits: false, permissionMode: 'request-review', quota: null })
  assert.equal(double.log.inputs[0].message.content[0].text, '测试')
  assert.equal((await permit.execute({ text: '再来', handoffs: [] })).stopped, '同一许可不能发送两次')
  assert.equal(double.log.inputs.length, 1)
})

test('a previous conversation is continued when agy still has it, and replaced by a new one when it does not', async t => {
  const kept = fakeAgy()
  const first = await (await seatWith(t, kept)).seat.probe({ selection, resumeSessionId: 'conversation-9' })
  assert.equal(first.facts.resumed, true)
  const permit = await first.authorize({ taskId: 'T', opId: 'T/neon', selection, scope: 'single' })
  assert.deepEqual([permit.nativeSessionId, permit.resumed], ['conversation-9', true])
  const context = { lines: [{ author: 'yan', text: '大家好' }, { author: 'claude', text: '你好' }], omitted: 0 }
  await permit.execute({ text: '继续', handoffs: [], context })
  const sent = kept.log.inputs[0].message.content[0].text
  assert.match(sent, /^以下是房间里在你上次发言之后的记录/)
  assert.match(sent, /\[Yan\]: 大家好\n\[Claude\]: 你好/)
  assert.match(sent, /现在 Yan 点名你。请回复下面这条：\n\n继续$/)
  await first.dispose()

  const lost = fakeAgy({ lost: true })
  const second = await (await seatWith(t, lost)).seat.probe({ selection, resumeSessionId: 'conversation-9' })
  assert.equal(second.state, 'ready')
  assert.equal(second.facts.resumed, false)
  assert.equal(lost.log.spawns.length, 2)
  assert.ok(!lost.log.spawns[1].args.includes('--conversation'))
  const fresh = await second.authorize({ taskId: 'T', opId: 'T/neon', selection, scope: 'single' })
  assert.deepEqual([fresh.nativeSessionId, fresh.resumed], ['conversation-1', false])
  await fresh.execute({ text: '继续', handoffs: [], context })
  assert.match(lost.log.inputs[0].message.content[0].text, /^你在 AI Room 群聊房间里[\s\S]*以下是房间里最近的记录/)
  await second.dispose()
})

test('a continued conversation is accepted: its inserted note is not a tool and its turn count is cumulative', async t => {
  const { result } = await turn(t, { steps: [{ step_index: 1, state: 'DONE', step_type: 'system_message', duration_seconds: 0.0001 }],
    result: { num_turns: 3 } })
  assert.equal(result.text, '收到')
})

test('the credits switch is passed to agy only when it is turned on for the seat', async t => {
  const double = fakeAgy()
  const { seat } = await seatWith(t, double)
  const report = await seat.probe({ selection, allowCredits: true })
  assert.equal(report.facts.useCredits, true)
  assert.equal(JSON.parse(double.log.spawns[0].args.at(-1)).useG1Credits, true)
  await report.dispose()
})

test('tools, errors, denied actions, another conversation, failure and silence never yield a reply', async t => {
  for (const [changes, pattern] of [
    [{ steps: [{ step_index: 1, state: 'DONE', step_type: 'tool_call', tool_name: 'run_command' }] }, /工具调用（run_command/],
    [{ steps: [{ step_index: 1, state: 'DONE', step_type: 'call_mcp_tool' }] }, /未识别的步骤（call_mcp_tool）/],
    [{ steps: [{ step_index: 1, state: 'ERROR', step_type: 'agent_response' }] }, /本轮出错/],
    [{ steps: [{ step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: {} } }] }, /不允许的工具调用（run_command/],
    [{ otherConversation: 'conversation-2' }, /另一个会话/],
    [{ result: { status: 'ERROR' } }, /未成功/],
    [{ result: { response: ' \n' } }, /没有正文/],
  ]) {
    const { result } = await turn(t, changes)
    assert.match(result.stopped, pattern)
    assert.equal(result.text, undefined)
  }
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 20)
  assert.match((await turn(t, { hang: true }, controller.signal)).result.stopped, /已取消/)
})

test('a failed model request agy retries by itself is noted, not taken for a tool; a turn that still fails says why', async t => {
  const busy = { step_index: 1, state: 'DONE', step_type: 'error_message',
    error: 'API error (attempt 1): transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-medium on the server: UNAVAILABLE (code 503)' }
  // agy tries again and the reply comes: it is used, and the error is part of the record.
  const recovered = await turn(t, { steps: [busy] })
  assert.equal(recovered.result.text, '收到')
  assert.ok(recovered.result.activity.some(line => /没有 gemini-4-neon-medium 的容量（503）.*自己重试/.test(line)))
  // Every attempt fails: the reason names the error, never a tool.
  const failed = await turn(t, { steps: [busy, { ...busy, step_index: 2 }], result: { status: 'ERROR' } })
  assert.match(failed.result.stopped, /未成功：Google 服务端暂时没有 gemini-4-neon-medium 的容量（503），重试 2 次都没成功/)
  assert.doesNotMatch(failed.result.stopped, /工具/)
  assert.equal(failed.result.text, undefined)
})

test('reply text is passed on while it is generated', async t => {
  const double = fakeAgy()
  const { seat } = await seatWith(t, double)
  const report = await seat.probe({ selection })
  const permit = await report.authorize({ taskId: 'T', opId: 'T/neon', selection })
  const seen = []
  await permit.execute({ text: '测试', handoffs: [], onText: text => seen.push(text) })
  await report.dispose()
  assert.deepEqual(seen, ['收', '收到', '收到\n'])
})

test('with file access the folder is added, edits are accepted only at the write level, and every tool path is checked', async t => {
  const ws = '/Users/someone/room folder'
  const args = launchArguments({ selection, access: { level: 'write', workspace: ws } })
  assert.equal(args[args.indexOf('--add-dir') + 1], ws)
  assert.equal(args[args.indexOf('--mode') + 1], 'accept-edits')
  assert.ok(!launchArguments({ selection, access: { level: 'read', workspace: ws } }).includes('--mode'))
  assert.ok(!launchArguments({ selection }).includes('--add-dir'))
  const tool = (name, path, state = 'DONE') => ({ step_index: 2, state, step_type: 'tool', tool_name: name,
    tool_info: JSON.stringify({ name, parameters: { Path: path } }) })
  const run = async (level, steps, result) => {
    const double = fakeAgy({ steps, result })
    const { seat } = await seatWith(t, double)
    const report = await seat.probe({ selection, access: { level, workspace: ws } })
    const permit = await report.authorize({ taskId: 'T', opId: 'T/neon', selection, scope: 'single' })
    const out = await permit.execute({ text: '测试', handoffs: [] })
    await report.dispose()
    return { out, double }
  }
  const pacer = { step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'call_mcp_tool',
    tool_info: { name: 'call_mcp_tool', parameters: { Arguments: { percent: 10 }, ServerName: 'codex-pacer_pacer_progress', ToolName: 'report_progress' } } }
  const ok = await run('write', [tool('read_file', ws + '/notes.txt', 'ACTIVE'), tool('read_file', ws + '/notes.txt'), pacer, tool('read_file', ws + '/missing.txt', 'ERROR'), tool('write_file', ws + '/reply.txt')],
    { denied_actions: ['run_command ls'] })
  assert.equal(ok.out.text, '收到')
  assert.deepEqual(ok.out.activity, ['读取 ' + ws + '/notes.txt', '报告进度（Pacer） 10%', '失败：读取 ' + ws + '/missing.txt', '写入 ' + ws + '/reply.txt', '被拒绝：run_command ls'])
  assert.match(ok.double.log.inputs[0].message.content[0].text, /你可以读取和修改工作文件夹 \/Users\/someone\/room folder 里的文件/)
  for (const [level, steps, pattern] of [
    ['write', [tool('read_file', '/Users/someone/other/secret.txt', 'ACTIVE')], /工作文件夹以外/],
    ['read', [tool('write_file', ws + '/x.txt', 'DONE')], /不允许的工具调用（write_file/],
    ['write', [tool('search_web', ws, 'DONE')], /不允许的工具调用（search_web/],
    ['write', [{ step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'call_mcp_tool',
      tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'github', ToolName: 'create_issue' } } }], /不允许的工具调用（call_mcp_tool \{"ServerName":"github"/],
    ['write', [{ step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'call_mcp_tool',
      tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'pacer_lookalike', ToolName: 'delete_all' } } }], /不允许的工具调用（call_mcp_tool/],
    ['write', [tool('read_file', ws + '/../escape.txt', 'ACTIVE')], /工作文件夹以外/],
  ]) assert.match((await run(level, steps)).out.stopped, pattern)
})

test('the private home links only ~/Library and allowed plugins, and removes links to others', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'airoom-neon-home-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const home = await preparePrivateHome(dir, [])
  await symlink('/nowhere/else', join(home, '.gemini', 'config', 'plugins', 'leftover'))
  await preparePrivateHome(dir, [])
  assert.deepEqual(await readdir(join(home, '.gemini', 'config', 'plugins')), [])
  assert.equal(await readlink(join(home, 'Library')), join(homedir(), 'Library'))
})

test('quota comes from agy\'s own usage and credits reports, per model group', () => {
  const usage = { response: 'Gemini Models\tWeekly Limit Remaining\t96%\tx\nGemini Models\tFive Hour Limit Remaining\t0%\tx\nClaude and GPT models\tWeekly Limit Remaining\t100%\tx\n' }
  const credits = { command: { data: { remaining_credits: 0 } } }
  assert.deepEqual(quotaFrom(usage, credits, 'gemini-4-neon-high'), { quota: '5 小时窗口剩余 0%，每周剩余 96%，AI Credits 0', fiveHour: 0, weekly: 96, credits: 0, fiveHourExact: 0, weeklyExact: 96 })
  assert.deepEqual(quotaFrom(usage, null, 'claude-opus-5-5-high').weekly, 100)
  assert.deepEqual(quotaFrom(null, null, 'gemini-4-neon-high'), { quota: null, fiveHour: null, weekly: null, credits: null, fiveHourExact: null, weeklyExact: null })
})

test('one reply\'s share of a window is read from the fractions agy reports, to a hundredth of a percent', async t => {
  const report = (weekly, five) => ({ response: 'Gemini Models\tWeekly Limit Remaining\t' + Math.round(weekly * 100) + '%\tx\nGemini Models\tFive Hour Limit Remaining\t' + Math.round(five * 100) + '%\tx\n',
    command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: weekly }, { window: '5h', remaining_fraction: five }] },
      { name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 1 }, { window: '5h', remaining_fraction: 1 }] }] } } })
  const reading = quotaFrom(report(0.9538493752479553, 0.9976853132247925), { command: { data: { remaining_credits: 12 } } }, 'gemini-4-neon-high')
  assert.equal(reading.weekly, 95)
  assert.ok(Math.abs(reading.weeklyExact - 95.38493752479553) < 1e-9 && Math.abs(reading.fiveHourExact - 99.76853132247925) < 1e-9)
  assert.equal(quotaFrom(report(0.5, 0.5), null, 'claude-opus-5-5-high').weeklyExact, 100)
  assert.equal(spentBetween(99.7685, 99.5312), 0.24)
  assert.equal(spentBetween(95.3849, 95.3849), 0)
  // A window that refilled between the two readings gives no figure.
  assert.equal(spentBetween(12.5, 100), null)
  assert.equal(spentBetween(null, 50), null)
  // In a turn: the windows and the credits are read before and after; the difference is what this reply took.
  const cwd = await mkdtemp(join(tmpdir(), 'airoom-neon-quota-'))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  const script = join(cwd, 'agy-reports.mjs')
  // Each report is read twice (before and after the reply); the two reports are counted in separate files
  // because the seat asks for them at the same time.
  await writeFile(script, `import { readFileSync, writeFileSync } from 'node:fs'
const command = process.argv[process.argv.indexOf('-p') + 1]
const file = ${JSON.stringify(join(cwd, 'reads'))} + command.replace('/', '-')
let n = 0
try { n = Number(readFileSync(file, 'utf8')) } catch {}
writeFileSync(file, String(n + 1))
if (command === '/usage') console.log(JSON.stringify(${JSON.stringify([report(0.9538, 0.9977), report(0.9533, 0.9953)])}[Math.min(n, 1)]))
else console.log(JSON.stringify({ command: { data: { remaining_credits: n ? 11.5 : 12 } } }))
`)
  const launcher = join(cwd, 'agy')
  await writeFile(launcher, '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(script) + ' "$@"\n', { mode: 0o755 })
  const double = fakeAgy({ result: { usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 0 } } })
  const seat = createNeonSeat({ binary: launcher, spawnFn: double.spawnFn, cwd, startTimeoutMs: 500, offline: () => false, settleMs: 0 })
  const probe = await seat.probe({ selection, allowCredits: true })
  assert.equal(probe.state, 'ready', probe.reason)
  const result = await (await probe.authorize({ taskId: 'T', opId: 'T/neon', selection })).execute({ text: '测试', handoffs: [] })
  await probe.dispose()
  assert.equal(result.route.quotaUsedFiveHour, 0.24)
  assert.equal(result.route.quotaUsedWeekly, 0.05)
  assert.equal(result.route.quotaUsedText, '这一条用了 5 小时窗口 0.24%、每周 0.05%')
  assert.equal(result.route.creditsUsed, 0.5)
  assert.deepEqual([result.route.quotaLeftFiveHour, result.route.quotaLeftWeekly], [99.53, 95.33])
  // No per-call figures from this agy: the result's own are kept.
  assert.deepEqual([result.route.tokensInput, result.route.tokensOutput, result.route.contextUsed, result.route.modelCalls], [100, 20, 120, undefined])
})

test('a reply\'s tokens are this turn\'s model calls added up, not the conversation total in the result', async t => {
  // A continued conversation: agy's result counts every turn so far; each answer step carries its own call.
  const { result } = await turn(t, {
    steps: [{ step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: '', usage: { input_tokens: 15517, output_tokens: 1128, thinking_tokens: 937, cache_read_tokens: 0 } },
      { step_index: 4, state: 'DONE', step_type: 'system_message' },
      { step_index: 5, state: 'DONE', step_type: 'agent_response', text_delta: '', usage: { input_tokens: 3280, output_tokens: 1694, thinking_tokens: 1680, cache_read_tokens: 13468 } }],
    result: { num_turns: 2, usage: { input_tokens: 36269, output_tokens: 3702, thinking_tokens: 3267, cache_read_tokens: 38975 } } })
  assert.deepEqual([result.route.tokensInput, result.route.tokensOutput, result.route.tokensThinking, result.route.tokensCacheRead, result.route.modelCalls],
    [18797, 2822, 2617, 13468, 2])
  // How full the conversation is: what the last call read (fresh and cached) plus what it wrote.
  assert.equal(result.route.contextUsed, 3280 + 13468 + 1694)
  assert.equal(result.route.tokensText, '输入 18797 · 输出 2822 · 思考 2617 · 缓存 13468')
})

test('words Yan adds that no model call picked up are handed over when the reply is about to end, and the reply goes on', async t => {
  let env, steer, permit
  const double = fakeAgy({ hang: true })
  const { seat, cwd } = await seatWith(t, double)
  const report = await seat.probe({ selection })
  env = double.log.spawns.at(-1).options.env
  assert.match(await readFile(join(cwd, 'home', '.gemini', 'config', 'hooks.json'), 'utf8'), /"Stop"[\s\S]*hook\.mjs' stop/)
  permit = await report.authorize({ taskId: 'T', opId: 'T/neon', selection })
  const texts = []
  const running = permit.execute({ text: '测试', handoffs: [], onSteerReady: fn => { steer = fn }, onText: text => texts.push(text) })
  // Nothing added: the reply may end.
  assert.deepEqual(await hook(env, 'stop', { terminationReason: 'NO_TOOL_CALL' }), {})
  assert.equal(await steer('再加一句结论'), true)
  // Stopping for another reason is left alone; the words stay for the normal end of the reply.
  assert.deepEqual(await hook(env, 'stop', { terminationReason: 'ERROR' }), {})
  const answer = await hook(env, 'stop', { terminationReason: 'NO_TOOL_CALL', executionNum: 0 })
  assert.equal(answer.decision, 'continue')
  assert.match(answer.reason, /途中补充[\s\S]*再加一句结论/)
  // Handed over once: the next stop is allowed.
  assert.deepEqual(await hook(env, 'stop', { terminationReason: 'NO_TOOL_CALL', continuationActive: true }), {})
  // agy then goes on in the same turn: a second answer step, and one result with the last answer only.
  const child = double.log.children.at(-1)
  const step = body => child.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conversation-1', ...body } }) + '\n')
  step({ step_index: 0, state: 'DONE', step_type: 'user_input' })
  step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '第一段。' })
  step({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '' })
  step({ step_index: 2, state: 'DONE', step_type: 'system_message' })
  step({ step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: '结论：可以。' })
  child.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-1', status: 'SUCCESS', response: '结论：可以。', num_turns: 1 } }) + '\n')
  const result = await running
  await report.dispose()
  assert.equal(result.text, '第一段。\n\n结论：可以。')
  assert.equal(texts.at(-1), '第一段。\n\n结论：可以。')
  assert.ok(result.activity.includes('Yan 中途补充（在回复结束前送到）：再加一句结论'))
  assert.equal(result.steerMissed, undefined)
})

test('agy\'s own web tools are let through only for a seat whose web switch is on', async t => {
  const calls = [{ name: 'search_web', args: { query: 'node lts' } }, { name: 'read_url_content', args: { Url: 'https://nodejs.org/' } }, { name: 'open_browser_url', args: { Url: 'https://nodejs.org/' } }]
  const decisions = async access => {
    const double = fakeAgy({ hang: true })
    const { seat } = await seatWith(t, double)
    const report = await seat.probe({ selection, access })
    const env = double.log.spawns.at(-1).options.env
    const controller = new AbortController()
    const running = (await report.authorize({ taskId: 'T', opId: 'T/neon', selection })).execute({ text: '测试', handoffs: [], signal: controller.signal })
    const out = []
    for (const call of calls) out.push((await hook(env, 'tool', { toolCall: call })).decision)
    controller.abort()
    await running
    await report.dispose()
    return { out, args: double.log.spawns.at(-1).args, facts: report.facts }
  }
  const off = await decisions({ level: 'text' })
  assert.deepEqual(off.out, ['deny', 'deny', 'deny'])
  assert.deepEqual(JSON.parse(off.args.at(-1)).permissions.allow, ['mcp(codex-pacer_pacer_progress/report_progress)'])
  const on = await decisions({ level: 'text', web: true })
  assert.deepEqual(on.out, ['allow', 'allow', 'deny'])
  assert.equal(on.facts.web, true)
  assert.deepEqual(JSON.parse(on.args.at(-1)).permissions.allow, ['mcp(codex-pacer_pacer_progress/report_progress)', 'read_url(*)'])
  // A search that ran is part of the record with the web switch on, and voids the reply with it off.
  const steps = [{ step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'search_web', tool_info: JSON.stringify({ parameters: { query: 'node lts' } }) }]
  const ran = async access => {
    const double = fakeAgy({ steps })
    const { seat } = await seatWith(t, double)
    const report = await seat.probe({ selection, access })
    const result = await (await report.authorize({ taskId: 'T', opId: 'T/neon', selection })).execute({ text: '测试', handoffs: [] })
    await report.dispose()
    return result
  }
  const withWeb = await ran({ level: 'text', web: true })
  assert.equal(withWeb.text, '收到')
  assert.deepEqual(withWeb.activity, ['搜索网页：node lts'])
  assert.match((await ran({ level: 'text' })).stopped, /不允许的工具调用（search_web/)
})

test('the offline switch keeps the seat closed', async t => {
  const double = fakeAgy()
  const { seat } = await seatWith(t, double, { offline: () => true })
  assert.equal((await seat.probe({ selection })).code, 'offline')
  assert.equal(double.log.spawns.length, 0)
})

// Runs the real hook script the way agy does: the tool call as JSON on stdin, the answer as JSON on stdout.
async function hook(env, kind, payload) {
  const { execFile } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const script = fileURLToPath(new URL('./hook.mjs', import.meta.url))
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [script, kind], { env: { PATH: '/usr/bin:/bin', ...env } }, (error, out) => error ? reject(error) : resolve(JSON.parse(out)))
    child.stdin.end(JSON.stringify(payload))
  })
}

test('every tool step is decided before it runs through the seat\'s hook; at the ask level Yan decides edits and commands', async t => {
  const ws = '/Users/someone/room folder'
  const asked = []
  const decisions = async (level, calls, approveAnswer = true) => {
    const double = fakeAgy({ hang: true })
    const { seat, cwd } = await seatWith(t, double)
    const report = await seat.probe({ selection, access: level === 'text' ? { level } : { level, workspace: ws } })
    const env = double.log.spawns.at(-1).options.env
    assert.ok(env.AIROOM_NEON_HOOK)
    assert.match(await readFile(join(cwd, 'home', '.gemini', 'config', 'hooks.json'), 'utf8'), /PreToolUse[\s\S]*hook\.mjs' tool[\s\S]*PreInvocation/)
    const permit = await report.authorize({ taskId: 'T', opId: 'T/neon', selection })
    const controller = new AbortController()
    let steer
    const running = permit.execute({ text: '测试', handoffs: [], signal: controller.signal, onSteerReady: fn => { steer = fn },
      approve: async request => { asked.push(request); return approveAnswer } })
    const out = []
    const answers = []
    for (const call of calls) { const answer = await hook(env, 'tool', { toolCall: call }); answers.push(answer); out.push(answer.decision) }
    assert.equal(await steer('改短一点'), true)
    const injected = await hook(env, 'invocation', {})
    controller.abort()
    const result = await running
    await report.dispose()
    assert.deepEqual(await hook(env, 'tool', { toolCall: { name: 'read_file', args: {} } }), { decision: 'deny', reason: 'AI Room 没有在等这一步，已拒绝。' })
    return { out, answers, injected, result }
  }
  const pacer = { name: 'call_mcp_tool', args: { ServerName: 'codex-pacer_pacer_progress', ToolName: 'report_progress' } }
  const text = await decisions('text', [{ name: 'read_file', args: { AbsolutePath: ws + '/a.txt' } }, pacer, { name: 'finish', args: {} }])
  assert.deepEqual(text.out, ['deny', 'allow', 'allow'])
  assert.match(text.injected.injectSteps[0].systemMessage.systemMessage, /途中补充[\s\S]*改短一点/)
  assert.ok(text.result.activity.includes('Yan 中途补充：改短一点'))
  assert.ok(text.result.activity.some(line => line.startsWith('已拒绝：read_file（这一席只回文字）')))
  const read = await decisions('read', [{ name: 'view_file', args: { AbsolutePath: ws + '/a.txt' } }, { name: 'view_file', args: { AbsolutePath: '/etc/hosts' } },
    { name: 'write_to_file', args: { TargetFile: ws + '/b.txt' } }])
  assert.deepEqual(read.out, ['allow', 'deny', 'deny'])
  const ask = await decisions('ask', [{ name: 'write_to_file', args: { TargetFile: ws + '/b.txt' } }, { name: 'run_command', args: { CommandLine: 'ls', Cwd: ws } },
    { name: 'write_to_file', args: { TargetFile: '/tmp/x' } }, { name: 'search_web', args: { query: 'x' } }])
  assert.deepEqual(ask.out, ['allow', 'allow', 'deny', 'deny'])
  assert.deepEqual(JSON.parse(launchArguments({ selection, access: { level: 'ask', workspace: ws } }).at(-1)).permissions.allow,
    ['mcp(codex-pacer_pacer_progress/report_progress)', 'command(*)'])
  assert.deepEqual(JSON.parse(launchArguments({ selection, access: { level: 'write', workspace: ws } }).at(-1)).permissions.allow,
    ['mcp(codex-pacer_pacer_progress/report_progress)'])
  assert.deepEqual(asked.map(item => [item.kind, item.summary]), [['edit', '写入 ' + ws + '/b.txt'], ['command', '运行 ls']])
  assert.ok(launchArguments({ selection, access: { level: 'ask', workspace: ws } }).includes('accept-edits'))
})

test('a step the hook refused does not void the reply; one that ran anyway does; refused requests are recorded', async t => {
  const refusedThenError = await turn(t, { steps: [{ step_index: 1, state: 'ERROR', step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: {} } }],
    result: { denied_actions: ['read_file /x'] } })
  assert.equal(refusedThenError.result.text, '收到')
  assert.ok(refusedThenError.result.activity.includes('被拒绝：read_file /x'))
})

test('at the ask level an edit or command that ran without an approval in this turn voids the reply', async t => {
  const ws = '/Users/someone/room folder'
  const double = fakeAgy({ steps: [{ step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command',
    tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' } } }] })
  const { seat } = await seatWith(t, double)
  const report = await seat.probe({ selection, access: { level: 'ask', workspace: ws } })
  const permit = await report.authorize({ taskId: 'T', opId: 'T/neon', selection })
  const result = await permit.execute({ text: '测试', handoffs: [], approve: async () => true })
  await report.dispose()
  assert.match(result.stopped, /未经批准执行了 run_command/)
})

test('a picture or PDF attached to the turn is opened with agy\'s view_file, whatever the access; nothing else is', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'airoom-neon-attach-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const picture = join(dir, '设计稿.png')
  const paper = join(dir, '说明.pdf')
  await writeFile(picture, Buffer.from('89504e47', 'hex'))
  await writeFile(paper, '%PDF-1.4\n')
  const attachments = [
    { name: '设计稿.png', type: 'image/png', size: 4, path: picture, image: { type: 'image/png', data: 'iVBORw==' } },
    { name: '说明.pdf', type: 'application/pdf', size: 9, path: paper, pdf: { data: 'JVBERg==' } },
    { name: 'notes.txt', type: 'text/plain', size: 2, path: join(dir, 'notes.txt'), text: 'hi', truncated: false }]
  const shownIn = input => [...input.message.content[0].text.matchAll(/放在 (.+?)。消息里/g)].map(match => match[1])

  // Text only: the copies may be opened, the originals and anything else may not.
  const double = fakeAgy({ hang: true })
  const { seat, cwd } = await seatWith(t, double)
  const report = await seat.probe({ selection })
  const env = double.log.spawns.at(-1).options.env
  const permit = await report.authorize({ taskId: 'T', opId: 'T/neon', selection })
  const controller = new AbortController()
  const running = permit.execute({ text: '看看附件', handoffs: [], signal: controller.signal, attachments })
  for (let i = 0; i < 200 && !double.log.inputs.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
  const content = double.log.inputs[0].message.content
  assert.deepEqual(content.map(block => block.type), ['text'])
  const shown = shownIn(double.log.inputs[0])
  assert.equal(shown.length, 2)
  assert.ok(shown.every(path => path.startsWith(join(cwd, 'inbox') + '/')))
  assert.equal(await readFile(shown[0], 'hex'), '89504e47')
  assert.match(content[0].text, /设计稿\.png（图片，放在 [\s\S]*说明\.pdf（PDF，放在 [\s\S]*【附件：notes\.txt】/)
  const answers = []
  for (const call of [{ name: 'view_file', args: { AbsolutePath: shown[0] } }, { name: 'read_file', args: { AbsolutePath: shown[1] } },
    { name: 'view_file', args: { AbsolutePath: picture } }, { name: 'view_file', args: { AbsolutePath: shown[0] + '/../../x' } },
    { name: 'write_to_file', args: { TargetFile: shown[0] } }, { name: 'list_dir', args: { DirectoryPath: join(cwd, 'inbox') } }]) {
    answers.push((await hook(env, 'tool', { toolCall: call })).decision)
  }
  assert.deepEqual(answers, ['allow', 'allow', 'deny', 'deny', 'deny', 'deny'])
  controller.abort()
  await running
  await report.dispose()
  assert.deepEqual(await readdir(join(cwd, 'inbox')), [], 'the copies are removed when the turn ends')

  // A view_file step on one of them is part of the reply, not a forbidden tool.
  const viewed = fakeAgy({ stepsFor: input => [{ step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'view_file',
    tool_info: JSON.stringify({ name: 'view_file', parameters: { AbsolutePath: shownIn(input)[0] } }) }] })
  const second = await seatWith(t, viewed)
  const report2 = await second.seat.probe({ selection })
  const result = await (await report2.authorize({ taskId: 'T', opId: 'T/neon', selection })).execute({ text: '看看附件', handoffs: [], attachments })
  await report2.dispose()
  assert.equal(result.text, '收到', result.stopped)
  assert.ok(result.activity.includes('查看附件 设计稿.png'))
})

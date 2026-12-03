// The web switch, checking by another seat, the task board, event triggers, queue order and resuming,
// catching up missed schedules, editing a file from the page, the ledger other programs can read, and the
// run log. Seats are local doubles; nothing is sent anywhere.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir } from 'node:fs/promises'
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openRoom } from './room.mjs'
import { isDue, normalizeSchedule } from './schedules.mjs'
import { markOf, normalizeTrigger } from './triggers.mjs'
import { previewFile, saveFile } from './folders.mjs'
import { createRunLog, runRecord } from './runs.mjs'
import { activityFrom, createActivityWriter } from './activity.mjs'

const seats = ['neon', 'claude', 'codex']
const selection = seat => ({ model: 'test-' + seat, effort: 'test-high' })
async function temporary(t, base = tmpdir()) {
  const directory = await mkdtemp(join(base, 'airoom-polish-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  return directory
}
async function workFolder(t) {
  const base = join(homedir(), '.cache')
  await mkdir(base, { recursive: true })
  return temporary(t, base)
}
async function command(room, cmd) { return room.dispatch({ ...cmd, revision: (await room.snapshot()).revision }) }
async function choose(room) { for (const seat of seats) await command(room, { type: 'select', seat, ...selection(seat) }) }

function seatsDouble({ reply = () => null, act = () => {} } = {}) {
  const seen = []
  const providers = {}
  for (const seat of seats) {
    providers[seat] = {
      inspect: async () => ({ state: 'ready', code: 'fixture', reason: 'local test', facts: {} }),
      probe: async ({ selection: chosen }) => chosen ? { state: 'ready', facts: {} } : { state: 'blocked', code: 'selection_required', reason: '未选择' },
      authorize: async ({ taskId, opId, selection: chosen }) => ({ provider: seat, taskId, opId, ...chosen, nativeSessionId: 's-' + seat,
        selectionEvidence: { model: 'request', effort: 'request' },
        async execute(input) {
          const { signal, onText, onStopped, onProgress, onSuggestion, approve, onSteerReady, ...rest } = input
          seen.push({ seat, ...structuredClone(rest) })
          await act(seat, input)
          const text = reply(seat, input) ?? 'reply from ' + seat
          return { taskId, opId, nativeSessionId: 's-' + seat, model: chosen.model, text, selectionEvidence: { model: 'response', effort: 'request' },
            route: { contextUsed: 1200, contextWindow: 200000, tokensInput: 900, tokensOutput: 300, quotaUsedFiveHour: 0.24, quotaUsedWeekly: 0.05, creditsUsed: 0 },
            activity: ['读取 a.txt'] }
        } }),
    }
  }
  return { providers, seen }
}

test('the web switch is part of a seat\'s access, in chat as well, and changing it starts a new session', async t => {
  const directory = await temporary(t)
  const { providers, seen } = seatsDouble()
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  await choose(room)
  assert.deepEqual((await room.snapshot()).web, { neon: false, claude: false, codex: false })
  await command(room, { type: 'web', seat: 'claude', enabled: true })
  await command(room, { type: 'ask', seat: 'claude', text: '查一下' }); await room.whenIdle()
  assert.deepEqual(seen.at(-1).access, { level: 'text', web: true })
  let state = await room.snapshot()
  assert.equal(state.web.claude, true)
  assert.deepEqual(state.events.find(e => e.kind === 'dispatch').access, { level: 'text', web: true })
  assert.equal(state.sessions.claude.continues, true)
  // A chat is text only, but a seat that may search still may.
  await command(room, { type: 'say', text: '大家好' }); await room.whenIdle()
  assert.deepEqual(Object.fromEntries(seen.slice(-3).map(item => [item.seat, item.access])), { neon: { level: 'text' }, claude: { level: 'text', web: true }, codex: { level: 'text' } })
  // Turning it off: the next turn is a new session, opened without the tools.
  await command(room, { type: 'web', seat: 'claude', enabled: false })
  state = await room.snapshot()
  assert.equal(state.sessions.claude.continues, false)
  assert.match(state.events.findLast(e => e.kind === 'web').text, /不联网/)
})

test('desktop memory is a per-seat switch for the seats that can bring it; it travels with access and a change starts a new session', async t => {
  const directory = await temporary(t)
  const { providers, seen } = seatsDouble()
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  await choose(room)
  assert.deepEqual((await room.snapshot()).desktopMemory, { neon: false, claude: false, codex: false })
  // Codex and Claude can bring their desktop memory; Neon cannot.
  await assert.rejects(command(room, { type: 'desktopmemory', seat: 'neon', enabled: true }), /不能带桌面端记忆/)
  await command(room, { type: 'ask', seat: 'codex', text: '第一条' }); await room.whenIdle()
  assert.deepEqual(seen.at(-1).access, { level: 'text' })
  await command(room, { type: 'desktopmemory', seat: 'codex', enabled: true })
  let state = await room.snapshot()
  assert.equal(state.desktopMemory.codex, true)
  assert.equal(state.sessions.codex.continues, false)
  assert.match(state.events.findLast(e => e.kind === 'desktopmemory').text, /只读，不生成新记忆/)
  assert.equal(state.events.findLast(e => e.kind === 'desktopmemory').actor, 'yan')
  await command(room, { type: 'ask', seat: 'codex', text: '第二条' }); await room.whenIdle()
  assert.deepEqual(seen.at(-1).access, { level: 'text', desktopMemory: true })
  state = await room.snapshot()
  assert.deepEqual(state.events.findLast(e => e.kind === 'dispatch').access, { level: 'text', desktopMemory: true })
  // The session opened with memory is continued while the switch stays on, in chat too.
  assert.equal(state.sessions.codex.continues, true)
  await command(room, { type: 'say', text: '大家好' }); await room.whenIdle()
  assert.deepEqual(Object.fromEntries(seen.slice(-3).map(item => [item.seat, item.access])), { neon: { level: 'text' }, claude: { level: 'text' }, codex: { level: 'text', desktopMemory: true } })
  // With file access the switch rides along with the folders.
  await command(room, { type: 'access', seat: 'codex', level: 'read' })
  await command(room, { type: 'ask', seat: 'codex', text: '看文件' }); await room.whenIdle()
  assert.equal(seen.at(-1).access.level, 'read')
  assert.equal(seen.at(-1).access.desktopMemory, true)
  await command(room, { type: 'desktopmemory', seat: 'codex', enabled: false })
  state = await room.snapshot()
  assert.equal(state.sessions.codex.continues, false)
  assert.match(state.events.findLast(e => e.kind === 'desktopmemory').text, /不带桌面端记忆/)
  // The switch survives reopening the room (it is in the ledger).
  await command(room, { type: 'desktopmemory', seat: 'codex', enabled: true })
  await room.close()
  const again = await openRoom({ directory, providers })
  t.after(() => again.close())
  assert.equal((await again.snapshot()).desktopMemory.codex, true)
})

test('Claude\'s desktop memory follows the room\'s folders: they ride along in its access, and a change of folders says what it brings', async t => {
  const directory = await temporary(t)
  const folder = await workFolder(t)
  const { providers, seen } = seatsDouble()
  const asked = []
  providers.claude.desktopMemory = folders => { asked.push(folders); return folders.length ? '找到：测试（1 个文件，10 字）。' : '这个房间还没附文件夹，暂时没有可带的。' }
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  await choose(room)
  await command(room, { type: 'desktopmemory', seat: 'claude', enabled: true })
  let state = await room.snapshot()
  assert.match(state.events.findLast(e => e.kind === 'desktopmemory').text, /Claude Code 里为这个房间的文件夹存的记忆[\s\S]*还没附文件夹/)
  await command(room, { type: 'ask', seat: 'claude', text: '你记得什么' }); await room.whenIdle()
  assert.deepEqual(seen.at(-1).access, { level: 'text', desktopMemory: true, memoryFolders: [] })
  assert.equal((await room.snapshot()).sessions.claude.continues, true)
  await command(room, { type: 'folders', list: [folder] })
  state = await room.snapshot()
  assert.match(state.events.findLast(e => e.kind === 'notice').text, /桌面端记忆跟着文件夹换了：找到：测试/)
  assert.deepEqual(asked.at(-1), [folder])
  // Other folders, other memory: the next turn is a new session that carries them.
  assert.equal(state.sessions.claude.continues, false)
  await command(room, { type: 'ask', seat: 'claude', text: '现在呢' }); await room.whenIdle()
  assert.deepEqual(seen.at(-1).access, { level: 'text', desktopMemory: true, memoryFolders: [folder] })
  // Codex is told no folders: its memory is not kept per folder.
  await command(room, { type: 'desktopmemory', seat: 'codex', enabled: true })
  await command(room, { type: 'ask', seat: 'codex', text: '你呢' }); await room.whenIdle()
  assert.deepEqual(seen.at(-1).access, { level: 'text', desktopMemory: true })
})

test('a reply refused right after the seat\'s client was updated says so; the version is kept in receipts and the run log', async t => {
  const directory = await temporary(t)
  let version = '1.0.0', refuse = false
  const { providers } = seatsDouble()
  const original = providers.codex.authorize
  providers.codex.authorize = async input => {
    const permit = await original(input)
    const execute = permit.execute
    return { ...permit, execute: async turn => {
      const result = await execute(turn)
      return refuse ? { taskId: result.taskId, opId: result.opId, nativeSessionId: result.nativeSessionId, stopped: '回复里出现了未知内容', route: { clientVersion: version } }
        : { ...result, route: { ...result.route, clientVersion: version } }
    } }
  }
  const runs = []
  const room = await openRoom({ directory, providers, onRun: run => runs.push(run) })
  t.after(() => room.close())
  await choose(room)
  await command(room, { type: 'ask', seat: 'codex', text: '第一条' }); await room.whenIdle()
  let state = await room.snapshot()
  assert.equal(state.events.findLast(e => e.kind === 'receipt').route.clientVersion, '1.0.0')
  assert.equal(runRecord(runs.at(-1)).clientVersion, '1.0.0')
  // Same version: a refusal is just a refusal.
  refuse = true
  await command(room, { type: 'ask', seat: 'codex', text: '第二条' }); await room.whenIdle()
  state = await room.snapshot()
  assert.ok(!/升级/.test(state.events.findLast(e => e.kind === 'interrupted').text))
  await command(room, { type: 'abort' })
  // The client changed since the last adopted reply.
  version = '1.1.0'
  await command(room, { type: 'ask', seat: 'codex', text: '第三条' }); await room.whenIdle()
  state = await room.snapshot()
  assert.match(state.events.findLast(e => e.kind === 'interrupted').text, /官方客户端从 1\.0\.0 升级到了 1\.1\.0/)
})

test('routing a message and summarizing the room are one-off asks: the seat is told so', async t => {
  const directory = await temporary(t)
  const asked = []
  const { providers } = seatsDouble({ reply: (seat, input) => input.text?.includes('分派员') ? '{"action":"single","seat":"codex","reason":"测试"}' : null })
  for (const seat of seats) {
    const probe = providers[seat].probe
    providers[seat].probe = async input => { asked.push({ seat, access: input.access }); return probe(input) }
  }
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  await choose(room)
  await command(room, { type: 'router', seat: 'claude', model: 'test-claude', effort: 'test-high' })
  await command(room, { type: 'route', text: '帮我看看这个' }); await room.whenIdle()
  const routing = asked.find(item => item.access?.oneOff)
  assert.equal(routing?.seat, 'claude')
  // The seat that then answers works in its ordinary session.
  assert.ok(asked.some(item => item.seat === 'codex' && !item.access?.oneOff))
})

test('checking by another seat: never the author, read only, the verdict is recorded, and work that failed goes back', async t => {
  const folder = await workFolder(t)
  const directory = await temporary(t)
  let verdicts = ['验收：不通过', '验收：通过']
  const { providers, seen } = seatsDouble({
    act: (seat, input) => { if (input.access?.level === 'write') writeFileSync(join(input.access.workspace, 'a.txt'), input.text.slice(0, 20) + '\n') },
    reply: (seat, input) => input.text.startsWith('请验收') ? '看了 a.txt 第 1 行。\n需要改：少了结尾。\n\n' + verdicts.shift() : null,
  })
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  await choose(room)
  await command(room, { type: 'folders', list: [folder] })
  for (const seat of ['claude', 'codex']) await command(room, { type: 'access', seat, level: 'write' })
  assert.equal((await room.snapshot()).verify, 'off')
  // Off: nothing is checked unless Yan asks; the author cannot be the checker.
  await command(room, { type: 'ask', seat: 'claude', text: '做 a' }); await room.whenIdle()
  let state = await room.snapshot()
  const first = state.board.tasks.at(-1)
  assert.deepEqual([first.state, first.changed, first.verdict, first.authors], ['done', 1, null, ['claude']])
  await assert.rejects(command(room, { type: 'verify', task: first.id, seat: 'claude' }), /验收要换一席/)
  await command(room, { type: 'verify', task: first.id, seat: '' }); await room.whenIdle()
  const check = seen.at(-1)
  // The last seat of the hand-off order that is not the author checks; it may write elsewhere but only reads here.
  assert.equal(check.seat, 'codex')
  assert.equal(check.access.level, 'read')
  assert.match(check.text, /你不是它的作者[\s\S]*【原来的请求】\n做 a[\s\S]*【Claude 的回复】[\s\S]*【改动的文件】\n- 新建 [\s\S]*a\.txt[\s\S]*【改动内容（节选）】[\s\S]*验收：通过/)
  state = await room.snapshot()
  assert.match(state.events.findLast(e => e.kind === 'verified').text, /Codex 验收 #\d+：不通过/)
  assert.deepEqual([state.board.tasks.length, state.board.tasks.at(-1).state, state.board.tasks.at(-1).verdict.by], [1, 'failed', 'codex'])
  // The room's context for other seats does not carry the long checking request.
  assert.ok(!JSON.stringify(seen.at(-1).context ?? {}).includes('你不是它的作者'))
  // Sent back to the author with the checker's remarks; with checking on, the redone work is checked by itself.
  await command(room, { type: 'verifymode', mode: 'auto' })
  await command(room, { type: 'fixfrom', task: first.id }); await room.whenIdle()
  const redo = seen.findLast(item => item.seat === 'claude')
  assert.match(redo.text, /Codex 验收你之前完成的工作，没有通过[\s\S]*【Codex 的验收意见】[\s\S]*少了结尾/)
  state = await room.snapshot()
  assert.deepEqual(state.board.tasks.map(task => [task.state, task.verdict?.state]), [['done', 'failed'], ['done', 'passed']])
  assert.deepEqual(state.board.tasks[0].redo.passed, true)
  assert.equal(state.events.filter(e => e.kind === 'verified').length, 2)
  // A task that changed nothing is not checked; a reply without a verdict line counts as not settled.
  seen.length = 0
  await command(room, { type: 'access', seat: 'claude', level: 'text' })
  await command(room, { type: 'ask', seat: 'claude', text: '只回一句' }); await room.whenIdle()
  assert.deepEqual(seen.map(item => item.seat), ['claude'])
  await command(room, { type: 'access', seat: 'claude', level: 'write' })
  verdicts = []
  await command(room, { type: 'ask', seat: 'claude', text: '再做 b' }); await room.whenIdle()
  state = await room.snapshot()
  assert.deepEqual([state.board.tasks.at(-1).state, state.board.tasks.at(-1).verdict.state], ['verify', 'unclear'])
  // Checking requests are not offered for rewriting, and are left out of an export.
  await assert.rejects(command(room, { type: 'revise', ref: state.events.findLast(e => e.kind === 'original' && e.verifies).event_id, text: 'x' }), /只能改写/)
})

test('strict checking: a task\'s worktree is not merged until another seat has passed it', async t => {
  const { execFileSync } = await import('node:child_process')
  const repo = await workFolder(t)
  const git = (...args) => execFileSync('/usr/bin/git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo }).toString()
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  git('add', '.'); git('commit', '-q', '-m', 'start')
  const directory = await temporary(t)
  let passes = false
  const { providers, seen } = seatsDouble({
    act: (seat, input) => { if (input.access?.level === 'write') writeFileSync(join(input.access.workspace, 'new.txt'), 'new\n') },
    reply: (seat, input) => input.text.startsWith('请验收') ? (passes ? '验收：通过' : '验收：不通过') : null,
  })
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  await choose(room)
  await command(room, { type: 'folders', list: [repo] })
  await command(room, { type: 'access', seat: 'claude', level: 'write' })
  await command(room, { type: 'access', seat: 'codex', level: 'read' })
  await command(room, { type: 'isolation', mode: 'worktree' })
  await command(room, { type: 'verifymode', mode: 'strict' })
  await command(room, { type: 'ask', seat: 'claude', text: '加一个文件' }); await room.whenIdle()
  let state = await room.snapshot()
  const tree = state.pendingWorktrees[0]
  // The checker looked at the task's worktree, not at the main folder.
  assert.equal(seen.at(-1).seat, 'codex')
  assert.deepEqual([seen.at(-1).access.level, seen.at(-1).access.workspace], ['read', tree.path])
  assert.equal(state.board.tasks[0].state, 'failed')
  await assert.rejects(command(room, { type: 'worktree', task: tree.task, action: 'merge' }), /还没有被另一席验收通过，不能合并/)
  passes = true
  await command(room, { type: 'verify', task: tree.task, seat: 'codex' }); await room.whenIdle()
  await command(room, { type: 'worktree', task: tree.task, action: 'merge' })
  assert.equal(readFileSync(join(repo, 'new.txt'), 'utf8'), 'new\n')
})

test('the board shows what waits, runs, is checked and is done; a queued request can be moved to the front', async t => {
  const directory = await temporary(t)
  let release
  const { providers, seen } = seatsDouble({ act: async (seat, input) => { if (input.text === 'slow') await new Promise(resolve => { release = resolve }) } })
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  await choose(room)
  await command(room, { type: 'ask', seat: 'claude', text: 'slow' })
  await command(room, { type: 'ask', seat: 'codex', text: 'second' })
  await command(room, { type: 'ask', seat: 'neon', text: 'third' })
  while (!release) await new Promise(resolve => setTimeout(resolve, 5))
  let state = await room.snapshot()
  assert.deepEqual(state.board.tasks.map(task => [task.text, task.state]), [['slow', 'running']])
  assert.deepEqual(state.board.queue.map(entry => entry.text), ['second', 'third'])
  assert.deepEqual(room.status().queue, 2)
  await command(room, { type: 'queuefront', id: state.board.queue[1].id })
  assert.deepEqual((await room.snapshot()).board.queue.map(entry => entry.text), ['third', 'second'])
  await assert.rejects(command(room, { type: 'queuefront', id: 'evt-999' }), /已不在排队中/)
  release()
  await room.whenIdle()
  state = await room.snapshot()
  assert.deepEqual(seen.map(item => item.text), ['slow', 'third', 'second'])
  assert.deepEqual(state.board.tasks.map(task => task.state), ['done', 'done', 'done'])
  assert.deepEqual(state.board.queue, [])
})

test('with "go on after reopening" the queue starts again by itself; the stalled task is closed, never resent', async t => {
  const directory = await temporary(t)
  let hold = true, release
  const { providers, seen } = seatsDouble({ act: async (seat, input) => { if (hold && input.text === 'slow') await new Promise(resolve => { release = resolve }) } })
  let room = await openRoom({ directory, providers })
  await choose(room)
  await command(room, { type: 'ask', seat: 'claude', text: 'slow' })
  await command(room, { type: 'ask', seat: 'codex', text: 'queued one' })
  while (!release) await new Promise(resolve => setTimeout(resolve, 5))
  const closing = room.close()
  release()
  await closing
  // Off (the default): the room reopens and waits.
  room = await openRoom({ directory, providers })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual([room.status().queue, room.status().busy, room.status().task.state], [1, false, 'interrupted_needs_review'])
  await command(room, { type: 'autoresume', enabled: true })
  await room.close()
  hold = false
  seen.length = 0
  room = await openRoom({ directory, providers })
  t.after(() => room.close())
  await new Promise(resolve => setTimeout(resolve, 30))
  await room.whenIdle()
  const state = await room.snapshot()
  assert.match(state.events.findLast(e => e.kind === 'abort').text, /房间重开：停在半路的这一条记为中止（已发出的消息不会重发，结果未知）/)
  assert.deepEqual(seen.map(item => [item.seat, item.text]), [['codex', 'queued one']])
  assert.equal(state.board.queue.length, 0)
})

test('event triggers: what is already there is the starting point; a new failure, review or merge wakes the room once', async t => {
  const directory = await temporary(t)
  const { providers, seen } = seatsDouble()
  let pr = null, reads = 0
  const room = await openRoom({ directory, providers, github: { pullRequest: async () => { reads++; return pr } } })
  t.after(() => room.close())
  await choose(room)
  assert.equal(normalizeTrigger({ id: 'a', kind: 'nope', text: 'x' }), null)
  assert.equal(normalizeTrigger({ id: 'a', kind: 'webhook', text: 'x', secret: 'short' }), null)
  await assert.rejects(command(room, { type: 'triggersave', trigger: { id: 'x', kind: 'checks_failed', text: '' } }), /事件触发设置不完整/)
  await command(room, { type: 'triggersave', trigger: { id: 'ci', name: 'CI 红了', kind: 'checks_failed', text: '检查失败了，看一下原因并提出修复办法', target: 'claude', enabled: true } })
  await room.runTriggers({ force: true })
  let state = await room.snapshot()
  assert.match(state.events.findLast(e => e.kind === 'triggered').text, /开始留意主文件夹当前分支的拉取请求（现在还没有）/)
  assert.equal(seen.length, 0)
  // Not polled more often than every two minutes unless asked to.
  const before = reads
  await room.runTriggers()
  assert.equal(reads, before)
  const base = { number: 7, title: '加登录', head: 'feat/login', state: 'OPEN', review: null, reviews: 0, comments: 0 }
  pr = { ...base, headSha: 'a'.repeat(40), checks: { pass: 2, fail: 0, pending: 1 }, failing: [] }
  await room.runTriggers({ force: true })
  assert.equal(seen.length, 0)
  pr = { ...base, headSha: 'a'.repeat(40), checks: { pass: 2, fail: 1, pending: 0 }, failing: ['build'] }
  assert.equal(markOf('checks_failed', pr), 'failed:aaaaaaaaaaaa:build')
  await room.runTriggers({ force: true }); await room.whenIdle()
  assert.deepEqual(seen.map(item => item.seat), ['claude'])
  assert.match(seen[0].text, /检查失败了，看一下原因并提出修复办法\n\n（触发原因）拉取请求 #7（加登录，分支 feat\/login） 的检查失败了：build。/)
  // The same failure does not wake the room again; a failure on a new commit does.
  await room.runTriggers({ force: true }); await room.whenIdle()
  assert.equal(seen.length, 1)
  pr = { ...pr, headSha: 'b'.repeat(40) }
  await room.runTriggers({ force: true }); await room.whenIdle()
  assert.equal(seen.length, 2)
  assert.deepEqual([markOf('checks_passed', { ...pr, checks: { pass: 3, fail: 0, pending: 0 } }), markOf('merged', { ...pr, state: 'MERGED' }), markOf('review', { ...pr, reviews: 1 }), markOf('merged', pr)],
    ['passed:bbbbbbbbbbbb', 'merged:7', 'review:7:1:0:', null])
  // A disabled trigger is not polled for; a deleted one is gone.
  await command(room, { type: 'triggersave', trigger: { id: 'ci', name: 'CI 红了', kind: 'checks_failed', text: '检查失败了', target: 'claude', enabled: false } })
  const quiet = reads
  await room.runTriggers({ force: true })
  assert.equal(reads, quiet)
  await command(room, { type: 'triggerdelete', id: 'ci' })
  assert.deepEqual((await room.snapshot()).triggers, [])
})

test('a schedule that catches up sends its latest missed run once, up to a week late', () => {
  const daily = normalizeSchedule({ id: 'd', text: '晨报', kind: 'daily', time: '09:00', days: [], catchUp: true })
  assert.equal(daily.catchUp, true)
  assert.equal(normalizeSchedule({ id: 'd', text: '晨报', kind: 'daily', time: '09:00', days: [] }).catchUp, undefined)
  assert.equal(normalizeSchedule({ id: 'd', text: '晨报', kind: 'daily', time: '09:00', days: [], catchUp: 'yes' }), null)
  const at = (h, m, day = 2) => new Date(2026, 11, day, h, m)
  const plain = { ...daily, catchUp: undefined }
  // Opened at 15:00 with the 9:00 run missed: only the catching-up one goes out, and only once.
  assert.equal(isDue(plain, { now: at(15, 0) }), false)
  assert.equal(isDue(daily, { now: at(15, 0) }), true)
  assert.equal(isDue(daily, { now: at(15, 1), lastRun: at(15, 0).toISOString() }), false)
  // Three days closed: one run, not three.
  assert.equal(isDue(daily, { now: at(15, 0, 5), lastRun: at(9, 0, 2).toISOString() }), true)
  assert.equal(isDue(daily, { now: at(15, 1, 5), lastRun: at(15, 0, 5).toISOString() }), false)
  const once = normalizeSchedule({ id: 'o', text: '提醒', kind: 'once', at: at(9, 0).toISOString(), catchUp: true })
  assert.equal(isDue(once, { now: at(9, 0, 5) }), true)
  assert.equal(isDue({ ...once, catchUp: undefined }, { now: at(9, 0, 5) }), false)
  assert.equal(isDue(once, { now: at(9, 0, 12) }), false)
})

test('a text file can be edited from the page: inside the folder only, never over a change made meanwhile', async t => {
  const folder = await temporary(t)
  writeFileSync(join(folder, 'notes.md'), '# 标题\n', { mode: 0o640 })
  mkdirSync(join(folder, '.git'))
  writeFileSync(join(folder, '.git', 'config'), 'x')
  writeFileSync(join(folder, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]))
  const opened = previewFile(folder, 'notes.md')
  assert.match(opened.stamp, /^\d+:\d+$/)
  const saved = saveFile(folder, 'notes.md', '# 标题\n\n加了一行。\n', { stamp: opened.stamp })
  assert.equal(readFileSync(join(folder, 'notes.md'), 'utf8'), '# 标题\n\n加了一行。\n')
  assert.equal(statSync(join(folder, 'notes.md')).mode & 0o777, 0o640)
  // Changed on disk since Yan opened it (a seat, another program): refused unless Yan says to overwrite.
  writeFileSync(join(folder, 'notes.md'), '别人改的\n')
  utimesSync(join(folder, 'notes.md'), new Date(), new Date(Date.now() + 5000))
  assert.throws(() => saveFile(folder, 'notes.md', '我的版本\n', { stamp: saved.stamp }), /在你打开之后又被改过/)
  assert.equal(readFileSync(join(folder, 'notes.md'), 'utf8'), '别人改的\n')
  saveFile(folder, 'notes.md', '我的版本\n', { stamp: saved.stamp, force: true })
  assert.equal(readFileSync(join(folder, 'notes.md'), 'utf8'), '我的版本\n')
  // New files; nothing outside the folder, under .git, binary or too large.
  assert.equal(saveFile(folder, 'new.txt', 'hello\n', { create: true }).path, 'new.txt')
  assert.throws(() => saveFile(folder, 'new.txt', 'again', { create: true }), /已经有同名的文件/)
  for (const [path, text, options, expected] of [['../escape.txt', 'x', { create: true }, /路径无效/], ['.git/config', 'x', {}, /路径无效/], ['pic.png', 'x', { force: true }, /不是文本文件/],
    ['notes.md', 'a\0b', { force: true }, /只能保存文本/], ['notes.md', 'x'.repeat(1024 * 1024 + 1), { force: true }, /1 MB/], ['missing.txt', 'x', { force: true }, /找不到/]]) {
    assert.throws(() => saveFile(folder, path, text, options), expected, path)
  }
  assert.equal(existsSync(join(folder, '..', 'escape.txt')), false)
})

test('the ledger can be read by another program while the room is open; there is still only one writer', async t => {
  const directory = await temporary(t)
  const { providers } = seatsDouble()
  const room = await openRoom({ directory, providers })
  await choose(room)
  await command(room, { type: 'ask', seat: 'claude', text: '你好' }); await room.whenIdle()
  const reader = new DatabaseSync(join(directory, 'room.sqlite'), { readOnly: true })
  const kinds = reader.prepare('SELECT body FROM events ORDER BY seq').all().map(row => JSON.parse(row.body).kind)
  assert.ok(kinds.includes('artifact') && kinds.includes('receipt'))
  assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  // The reader stays open while the room writes more, and sees it.
  await command(room, { type: 'note', text: '再记一条' })
  assert.equal(reader.prepare('SELECT COUNT(*) AS n FROM events').get().n, (await room.snapshot()).revision)
  reader.close()
  await assert.rejects(openRoom({ directory, providers }), /此房间已有写入进程/)
  await room.close()
  const again = await openRoom({ directory, providers })
  t.after(() => again.close())
  assert.equal((await again.snapshot()).events.find(e => e.kind === 'message').text, '再记一条')
})

test('every finished run is one line for other programs: what ran and what it cost, never what was said', async t => {
  const directory = await temporary(t)
  const { providers } = seatsDouble({ reply: (seat, input) => input.text === 'bad' ? '' : null })
  const runs = []
  const room = await openRoom({ directory, providers, onRun: run => runs.push(run) })
  t.after(() => room.close())
  await choose(room)
  await command(room, { type: 'web', seat: 'neon', enabled: true })
  await command(room, { type: 'ask', seat: 'neon', text: '一条秘密的话' }); await room.whenIdle()
  await command(room, { type: 'ask', seat: 'neon', text: 'bad' }); await room.whenIdle()
  assert.deepEqual(runs.map(run => [run.seat, run.state, run.web]), [['neon', 'done', true], ['neon', 'failed', true]])
  const record = runRecord(runs[0], { room: { id: 'r1', name: '日常' }, folders: { neon: '/seat/neon', claude: '/seat/claude', codex: '/seat/codex' } })
  assert.deepEqual({ ...record, at: null, startedAt: null, finishedAt: null, durationMs: null, opId: null, taskId: null }, {
    schema: 'airoom-run/1', at: null, room: { id: 'r1', name: '日常' }, seat: 'neon', client: 'antigravity-agy', opId: null, taskId: null, scope: 'single',
    state: 'done', model: 'test-neon', effort: 'test-high', sessionId: 's-neon', runFile: '/seat/neon/home/.gemini/antigravity-cli/conversations/s-neon.db',
    startedAt: null, finishedAt: null, durationMs: null, access: 'text', web: true,
    tokens: { input: 900, output: 300, thinking: null, cacheRead: null }, quotaUsed: { fiveHour: 0.24, weekly: 0.05 }, creditsUsed: 0,
    contextUsed: 1200, contextWindow: 200000, quota: null, clientVersion: null, steps: 1, changedFiles: 0 })
  assert.ok(record.durationMs >= 0 && record.finishedAt >= record.startedAt)
  const file = join(directory, 'out', 'runs.jsonl')
  const log = createRunLog(file, { maxBytes: 1000 })
  for (const run of runs) log.append(run, { room: { id: 'r1', name: '日常' } })
  const lines = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.map(line => line.state), ['done', 'failed'])
  assert.ok(!readFileSync(file, 'utf8').includes('秘密'))
  assert.equal(statSync(file).mode & 0o777, 0o600)
  // Past the size limit the old lines move aside.
  log.append(runs[0])
  assert.ok(existsSync(join(directory, 'out', 'runs.1.jsonl')))
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1)
  // The activity file names every room and what waits in it, and each seat's web switch.
  const state = { ...(await room.snapshot()), roomId: 'r1', rooms: { current: 'r1', list: [{ id: 'r1', name: '日常', status: { open: true, ...room.status() } },
    { id: 'r2', name: '别处', status: { open: true, busy: true, task: { id: 't', state: 'running', scope: 'single', seat: 'codex' }, queue: 2, approvals: 1, plan: false, worktrees: 0 } }] } }
  const activity = activityFrom(state, { folders: { neon: '/seat/neon', claude: '/seat/claude', codex: '/seat/codex' } })
  assert.deepEqual(activity.rooms[1], { id: 'r2', name: '别处', current: false, open: true, busy: true, task: { id: 't', state: 'running', scope: 'single', seat: 'codex' }, queue: 2,
    waiting: { approvals: 1, plan: false, worktrees: 0 }, finished: null, link: 'airoom://room/r2', waitingLink: 'airoom://room/r2?show=waiting' })
  // The seat's last run here is the one that was not adopted, so it has no cost figures.
  assert.deepEqual([activity.seats.neon.web, activity.seats.claude.web, activity.seats.neon.live, activity.seats.neon.state, activity.seats.neon.lastRun.creditsUsed], [true, false, null, 'interrupted', null])
})

test('the page may only send the new commands in their exact shape', async () => {
  const { checkCommand } = await import('./host.mjs')
  const ok = [{ type: 'web', revision: 1, seat: 'neon', enabled: true }, { type: 'desktopmemory', revision: 1, seat: 'codex', enabled: false }, { type: 'autoresume', revision: 1, enabled: false }, { type: 'queuefront', revision: 1, id: 'evt-3' },
    { type: 'verifymode', revision: 1, mode: 'strict' }, { type: 'verify', revision: 1, task: 'abc', seat: '' }, { type: 'verify', revision: 1, task: 'abc', seat: 'codex' },
    { type: 'fixfrom', revision: 1, task: 'abc' }, { type: 'triggersave', revision: 1, trigger: { kind: 'webhook', text: 'x' } }, { type: 'triggerdelete', revision: 1, id: 'ci' }, { type: 'triggerrun', revision: 1, id: 'ci' }]
  for (const cmd of ok) assert.equal(checkCommand(cmd), true, JSON.stringify(cmd))
  const bad = [{ type: 'web', revision: 1, seat: 'gpt', enabled: true }, { type: 'desktopmemory', revision: 1, seat: 'codex', enabled: 'on' }, { type: 'desktopmemory', revision: 1, seat: 'codex' }, { type: 'web', revision: 1, seat: 'neon', enabled: 'yes' }, { type: 'web', revision: 1, seat: 'neon' },
    { type: 'autoresume', revision: 1, enabled: 1 }, { type: 'queuefront', revision: 1, id: '' }, { type: 'verifymode', revision: 1, mode: 'always' },
    { type: 'verify', revision: 1, task: '', seat: '' }, { type: 'verify', revision: 1, task: 'abc', seat: 'yan' }, { type: 'fixfrom', revision: 1, task: 'abc', extra: 1 },
    { type: 'triggersave', revision: 1, trigger: 'x' }, { type: 'triggerdelete', revision: 1, id: '../x' }, { type: 'triggerrun', revision: 1 }]
  for (const cmd of bad) assert.equal(checkCommand(cmd), false, JSON.stringify(cmd))
})

test('the activity file carries progress, totals that only grow, the process that keeps it, and where a task ended', async t => {
  const directory = await temporary(t)
  let release
  const { providers } = seatsDouble({ act: async (seat, input) => {
    if (input.text === 'long') { input.onProgress(40); await new Promise(resolve => { release = resolve }); input.onProgress(100) }
  } })
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  await choose(room)
  await command(room, { type: 'ask', seat: 'claude', text: 'short' }); await room.whenIdle()
  assert.deepEqual((await room.snapshot()).progress, { neon: null, claude: null, codex: null })
  await command(room, { type: 'ask', seat: 'claude', text: 'long' })
  while (!release) await new Promise(resolve => setTimeout(resolve, 5))
  // While it replies: the percentage it last reported to Pacer, in this room and in the room's own summary.
  const during = await room.snapshot()
  assert.equal(during.progress.claude.percent, 40)
  const live = room.status().lives[0]
  assert.deepEqual([live.seat, live.progress.percent, typeof live.startedAt], ['claude', 40, 'string'])
  const rooms = () => ({ current: 'r1', list: [{ id: 'r1', name: '日常', status: { open: true, ...room.status() } },
    { id: 'r2', name: '别处', status: { open: true, busy: false, usage: { claude: { runs: 3, input: 100, output: 10, thinking: 0, cacheRead: 5, fiveHour: 0, weekly: 0, credits: 0 } },
      finished: { taskId: 'old', state: 'completed', at: '2020-01-01T00:00:00.000Z', scope: 'single', seats: ['codex'], answered: ['codex'] } } }] })
  const options = { folders: { neon: '/s/neon', claude: '/s/claude', codex: '/s/codex' }, process: { pid: 4242, startedAt: '2026-12-02T00:00:00.000Z' } }
  let activity = activityFrom({ ...during, roomId: 'r1', rooms: rooms() }, options)
  assert.deepEqual(activity.process, { pid: 4242, startedAt: '2026-12-02T00:00:00.000Z' })
  assert.equal(activity.closedAt, null)
  assert.deepEqual([activity.seats.claude.state, activity.seats.claude.progress.percent, activity.seats.claude.running.room.name, activity.seats.claude.running.progress.percent], ['replying', 40, '日常', 40])
  assert.equal(activity.seats.codex.running, null)
  release()
  await room.whenIdle()
  const after = await room.snapshot()
  // The last percentage stays until the seat's next run starts.
  assert.equal(after.progress.claude.percent, 100)
  activity = activityFrom({ ...after, roomId: 'r1', rooms: rooms() }, options)
  // Totals: this room's two adopted replies plus the other room's three; they never go down.
  assert.deepEqual(activity.seats.claude.totals, { runs: 5, tokens: { input: 1900, output: 610, thinking: 0, cacheRead: 5 }, quotaUsed: { fiveHour: 0.48, weekly: 0.1 }, creditsUsed: 0 })
  assert.deepEqual(activity.seats.neon.totals.runs, 0)
  // The task that ended last, in whichever room: which room, which seats, and a link the app opens.
  const { taskId, at, seq, ...finished } = activity.finished
  assert.deepEqual(finished, { state: 'completed', scope: 'single', seats: ['claude'], answered: ['claude'], room: { id: 'r1', name: '日常' }, link: 'airoom://room/r1' })
  assert.equal(activity.rooms[1].finished.taskId, 'old')
  assert.equal(activity.waiting.link, 'airoom://room/r1?show=waiting')
  assert.ok(!JSON.stringify(activity).includes('reply from'))
  // An orderly close marks the file: no process, nobody replying.
  const file = join(directory, 'out', 'activity.json')
  const writer = createActivityWriter(file, options)
  await writer.write(async () => ({ ...during, roomId: 'r1', rooms: rooms() }))
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).seats.claude.state, 'replying')
  writer.close(new Date('2026-12-02T12:00:00.000Z'))
  const closed = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual([closed.process, closed.closedAt, closed.seats.claude.state, closed.seats.claude.running, closed.rooms[0].busy], [null, '2026-12-02T12:00:00.000Z', 'interrupted', null, false])
})

test('a chosen seat\'s guess at Yan\'s next message is kept for the input box until Yan says something', async t => {
  const directory = await temporary(t)
  const { providers, seen } = seatsDouble({ act: (seat, input) => { input.onSuggestion?.('  ' + seat + ' 猜：继续  ') } })
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  await choose(room)
  // Off by default: no seat is asked to predict.
  await command(room, { type: 'ask', seat: 'codex', text: '你好' }); await room.whenIdle()
  let state = await room.snapshot()
  assert.deepEqual([state.suggest, state.suggestion, state.suggestionPending, seen.at(-1).access.suggest], [null, null, false, undefined])
  await assert.rejects(command(room, { type: 'suggest', seat: 'neon' }), /只有 Claude 和 Codex/)
  await command(room, { type: 'suggest', seat: 'codex' })
  assert.match((await room.snapshot()).events.at(-1).text, /Codex 每次回复后预测你的下一句/)
  // Only the chosen seat is asked, and only its guess is kept.
  await command(room, { type: 'ask', seat: 'claude', text: '问 Claude' }); await room.whenIdle()
  assert.deepEqual([seen.at(-1).access.suggest, (await room.snapshot()).suggestion], [undefined, null])
  await command(room, { type: 'ask', seat: 'codex', text: '问 Codex' }); await room.whenIdle()
  state = await room.snapshot()
  assert.equal(seen.at(-1).access.suggest, true)
  assert.deepEqual([state.suggestion.text, state.suggestion.seat, state.suggestionPending], ['codex 猜：继续', 'codex', false])
  // It is not in the ledger and is never sent by itself.
  assert.ok(!state.events.some(e => String(e.text).includes('猜：继续')))
  // Whatever Yan says next clears it; a plain note too.
  await command(room, { type: 'note', text: '我自己说一句' })
  assert.equal((await room.snapshot()).suggestion, null)
  // In a chat where everyone answers, the chosen seat still predicts.
  await command(room, { type: 'say', text: '大家好' }); await room.whenIdle()
  assert.equal((await room.snapshot()).suggestion.seat, 'codex')
  await command(room, { type: 'suggest', seat: '' })
  assert.deepEqual([(await room.snapshot()).suggest, (await room.snapshot()).suggestion], [null, null])
})

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { activityFrom, runFileFor, schema } from './activity.mjs'

process.env.AIROOM_OFFLINE = '1'

test('each seat shows its model, state, session and where the official client keeps that session; no message text', async t => {
  const home = await mkdtemp(join(tmpdir(), 'airoom-activity-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const folders = { claude: '/Users/x/Projects/AI Room/p1/live/state/seats/claude/', neon: '/s/neon', codex: '/s/codex' }
  const day = join(home, '.codex', 'sessions', '2026', '12', '02')
  await mkdir(day, { recursive: true })
  await writeFile(join(day, 'rollout-2026-12-02T01-00-00-thread-abc123.jsonl'), '')
  const at = '2026-12-02T01:00:00'
  const events = [
    { seq: 1, kind: 'dispatch', seat: 'claude', opId: 'op-1', taskId: 't1', at, selection: { model: 'claude-sonnet-5-5', effort: 'high' }, text: '已登记' },
    { seq: 2, kind: 'artifact', seat: 'claude', opId: 'op-1', taskId: 't1', text: '秘密的回复正文' },
    { seq: 3, kind: 'receipt', seat: 'claude', opId: 'op-1', taskId: 't1', at, nativeSessionId: 'sess-claude-1', selection: { model: 'claude-sonnet-5-5', effort: 'high' },
      route: { tokensInput: 10, tokensOutput: 2, tokensThinking: 0, tokensCacheRead: 5, tokensText: '输入 10 · 输出 2 · 思考 0 · 缓存 5',
        quotaUsedFiveHour: 1, quotaUsedWeekly: 0, quotaUsedText: '这一条用了 5 小时窗口 1%、每周 0%' } },
    { seq: 4, kind: 'dispatch', seat: 'codex', opId: 'op-2', taskId: 't2', at, nativeSessionId: 'thread-abc123', selection: { model: 'gpt-6.2-astra', effort: 'high' } },
    { seq: 5, kind: 'blocked', seat: 'neon', opId: null, taskId: 't3', text: '额度用完' },
  ]
  const state = { roomId: 'first', rooms: { current: 'first', list: [{ id: 'first', name: '测试记录' }] }, events,
    selections: { neon: { model: 'gemini-4-neon-high', effort: 'high' }, claude: { model: 'claude-sonnet-5-5', effort: 'high' }, codex: { model: 'gpt-6.2-astra', effort: 'high' } },
    task: { id: 't2', state: 'running', seat: 'codex', scope: 'single' }, live: { seat: 'codex', text: '正在写' },
    quotas: { claude: { quota: '5 小时窗口已用 30%', at } }, access: { neon: 'text', claude: 'write', codex: 'text' },
    routing: null, router: { seat: 'claude', model: 'claude-haiku-5-5', effort: 'low' } }
  const report = activityFrom(state, { now: new Date(at), home, folders })
  assert.equal(report.schema, schema)
  assert.deepEqual(report.room, { id: 'first', name: '测试记录' })
  assert.deepEqual([report.seats.claude.state, report.seats.codex.state, report.seats.neon.state], ['done', 'replying', 'blocked'])
  assert.equal(report.seats.claude.lastRun.runFile, join(home, '.claude', 'projects', '-Users-x-Projects-AI-Room-p1-live-state-seats-claude', 'sess-claude-1.jsonl'))
  assert.equal(report.seats.codex.lastRun.runFile, join(day, 'rollout-2026-12-02T01-00-00-thread-abc123.jsonl'))
  assert.deepEqual([report.seats.claude.quota, report.seats.claude.access, report.seats.neon.lastRun], ['5 小时窗口已用 30%', 'write', null])
  const run = report.seats.claude.lastRun
  assert.deepEqual([run.tokens, run.quotaUsed], [{ input: 10, output: 2, thinking: 0, cacheRead: 5 }, { fiveHour: 1, weekly: 0 }])
  assert.deepEqual([run.tokensText, run.quotaUsedText], ['输入 10 · 输出 2 · 思考 0 · 缓存 5', '这一条用了 5 小时窗口 1%、每周 0%'])
  assert.deepEqual([report.seats.codex.lastRun.tokens, report.seats.codex.lastRun.tokensText], [null, null])
  assert.doesNotMatch(JSON.stringify(report), /秘密|正在写|额度用完/)
  assert.equal(runFileFor('neon', 'conv-123456', { folders }), '/s/neon/home/.gemini/antigravity-cli/conversations/conv-123456.db')
  assert.equal(runFileFor('claude', '../escape', { folders }), null)
})

test('the local entry keeps the activity file current beside the rooms', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'airoom-activity-rooms-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { openLocalRooms } = await import('./host.mjs')
  const rooms = await openLocalRooms(directory)
  t.after(() => rooms.close())
  const file = join(directory, 'activity.json')
  const read = async () => { for (let i = 0; i < 50 && !existsSync(file); i++) await new Promise(r => setTimeout(r, 10)); return JSON.parse(readFileSync(file, 'utf8')) }
  assert.equal((await read()).seats.claude.model, null)
  const room = rooms.current()
  await room.dispatch({ type: 'select', seat: 'claude', model: 'claude-haiku-5-5', effort: 'low', revision: (await room.snapshot()).revision })
  let report
  for (let i = 0; i < 50; i++) { report = await read(); if (report.seats.claude.model) break; await new Promise(r => setTimeout(r, 10)) }
  assert.deepEqual([report.seats.claude.model, report.seats.claude.effort, report.room.name], ['claude-haiku-5-5', 'low', '第一个房间'])
  await rooms.create('日常')
  for (let i = 0; i < 50; i++) { report = await read(); if (report.room.name === '日常') break; await new Promise(r => setTimeout(r, 10)) }
  assert.equal(report.room.name, '日常')
})

// Talking a plan through until every seat agrees, then doing it once Yan approves. Seats are local doubles.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRoom, planIn, stanceIn, consensusRounds } from './room.mjs'
import { compose } from './providers/prompt.mjs'
import { normalizeScene, consensusScene } from './scenes.mjs'
import { checkCommand } from './host.mjs'

const seats = ['neon', 'claude', 'codex']
const selection = seat => ({ model: 'test-' + seat, effort: 'test-high' })
async function temporary(t, base = tmpdir()) {
  const directory = await mkdtemp(join(base, 'airoom-consensus-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  return directory
}
async function command(room, cmd) { return room.dispatch({ ...cmd, revision: (await room.snapshot()).revision }) }
// Each seat says the next line of its script; what it was given is kept.
function scripted(lines) {
  const seen = []
  const said = Object.fromEntries(seats.map(seat => [seat, 0]))
  const providers = {}
  for (const seat of seats) {
    providers[seat] = {
      inspect: async () => ({ state: 'ready', code: 'fixture', reason: 'local test', facts: {} }),
      probe: async ({ selection: chosen }) => chosen ? { state: 'ready', facts: {} } : { state: 'blocked', code: 'selection_required', reason: '未选择' },
      authorize: async ({ taskId, opId, selection: chosen, scope }) => ({ provider: seat, taskId, opId, ...chosen, nativeSessionId: 's-' + seat,
        selectionEvidence: { model: 'request', effort: 'request' },
        async execute(input) {
          seen.push({ seat, scope: input.scope, authorizedAs: scope, text: input.text, access: structuredClone(input.access), review: structuredClone(input.review ?? null),
            handoffs: input.handoffs.map(item => ({ seat: item.seat, part: item.part ?? null, text: item.text })), mentions: input.mentions })
          const list = lines[seat] ?? []
          const text = typeof lines === 'function' ? lines(seat, input, said[seat]) : list[Math.min(said[seat], list.length - 1)] ?? '立场：同意'
          said[seat]++
          return { taskId, opId, nativeSessionId: 's-' + seat, model: chosen.model, text, selectionEvidence: { model: 'response', effort: 'request' } }
        } }),
    }
  }
  return { providers, seen }
}
const plan = (body, note = '') => '【方案】\n' + body + '\n【方案结束】\n' + note + '\n立场：修改'

test('a reply puts a plan between two marked lines and ends with its stance', () => {
  assert.equal(planIn('先说两句。\n【方案】\n1. 做 A\n2. 做 B\n【方案结束】\n改了第二步。\n立场：修改'), '1. 做 A\n2. 做 B')
  assert.equal(planIn('**【方案】**\n只有一步\n\n立场：修改'), '只有一步')
  assert.equal(planIn('我同意。\n立场：同意'), null)
  assert.equal(planIn('提到【方案】这个词，但不是单独一行'), null)
  assert.deepEqual([stanceIn('好。\n立场：同意'), stanceIn('**立场：修改**'), stanceIn('> 立场: 同意\n后来又想了想。\n立场：修改'), stanceIn('没有写立场')], ['agree', 'change', 'change', null])
  assert.equal(normalizeScene(consensusScene).mode, 'consensus')
  assert.equal(normalizeScene({ ...consensusScene, members: ['claude'] }), null)
  for (const cmd of [{ type: 'consensus', revision: 1, text: '商议一下' }, { type: 'consensusact', revision: 1, ref: 'abc', action: 'execute', seat: '', note: '' },
    { type: 'consensusact', revision: 1, ref: 'abc', action: 'more', seat: '', note: '再想想' }]) assert.equal(checkCommand(cmd), true, JSON.stringify(cmd))
  for (const cmd of [{ type: 'consensus', revision: 1, text: ' ' }, { type: 'consensusact', revision: 1, ref: 'abc', action: 'merge', seat: '', note: '' },
    { type: 'consensusact', revision: 1, ref: '', action: 'drop', seat: '', note: '' }, { type: 'consensusact', revision: 1, ref: 'abc', action: 'execute', seat: 'yan', note: '' }]) assert.equal(checkCommand(cmd), false, JSON.stringify(cmd))
})

test('the seats talk in rounds until everyone agrees with the latest plan; Yan approves it and one seat does it', async t => {
  const folder = await temporary(t, await (async () => { const base = join(homedir(), '.cache'); await mkdir(base, { recursive: true }); return base })())
  const directory = await temporary(t)
  const { providers, seen } = scripted({
    neon: [plan('1. 做 A'), '第二步有道理。\n立场：同意'],
    claude: ['可以。\n立场：同意', '补得对。\n立场：同意'],
    codex: ['少了收尾。\n' + plan('1. 做 A\n2. 做 B', '加了第二步，因为 A 之后要收尾。'), '立场：同意'],
  })
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  await command(room, { type: 'select', seat: 'claude', ...selection('claude') })
  await assert.rejects(command(room, { type: 'consensus', text: '怎么做这件事' }), /至少要两席/)
  for (const seat of ['neon', 'codex']) await command(room, { type: 'select', seat, ...selection(seat) })
  await command(room, { type: 'folders', list: [folder] })
  await command(room, { type: 'access', seat: 'claude', level: 'write' })
  await command(room, { type: 'consensus', text: '怎么做这件事' })
  await room.whenIdle()
  let state = await room.snapshot()
  // Round 1: Neon proposes, Claude agrees, Codex puts a fuller plan forward. Round 2: the other two agree with it;
  // Codex, whose plan it is, is not asked again.
  assert.deepEqual(seen.map(item => item.seat), ['neon', 'claude', 'codex', 'neon', 'claude'])
  assert.ok(seen.every(item => item.scope === 'consensus' && item.authorizedAs === 'consensus' && item.mentions === false))
  assert.deepEqual(seen.map(item => item.review.round), [1, 1, 1, 2, 2])
  assert.equal(seen[0].review.max, consensusRounds)
  // While talking a seat that may write only reads.
  assert.deepEqual([seen[1].access.level, seen[1].access.workspace], ['read', folder])
  // Each is shown the plan in force and what was said since it.
  assert.deepEqual(seen[0].handoffs, [])
  assert.deepEqual(seen[1].handoffs, [{ seat: 'neon', part: 'plan', text: '1. 做 A' }])
  assert.deepEqual(seen[2].handoffs.map(item => [item.seat, item.part]), [['neon', 'plan'], ['claude', 'said']])
  assert.deepEqual(seen[3].handoffs, [{ seat: 'codex', part: 'plan', text: '1. 做 A\n2. 做 B' }])
  assert.deepEqual(seen[4].handoffs.map(item => [item.seat, item.part]), [['codex', 'plan'], ['neon', 'said']])
  assert.match(state.events.findLast(e => e.kind === 'skipped').text, /其余席位都已同意当前方案/)
  assert.match(state.events.findLast(e => e.kind === 'consensus').text, /商议 2 轮后定稿：Codex 执笔，基米氖、Claude 同意。等你批准后执行。/)
  const pending = state.pendingConsensus
  assert.deepEqual([pending.state, pending.rounds, pending.plan.seat, pending.plan.text, pending.agreeing, pending.objecting, pending.executor],
    ['agreed', 2, 'codex', '1. 做 A\n2. 做 B', ['neon', 'claude'], [], 'claude'])
  // One card on the board for the whole deliberation, waiting for Yan; nothing has been done yet.
  assert.deepEqual(state.board.tasks.map(task => [task.state, task.consensus]), [['waiting', 'agreed']])
  assert.equal(room.status().plan, true)
  // Yan approves: the settled plan goes to the chosen seat as a task, with its usual access.
  await command(room, { type: 'consensusact', ref: pending.ref, action: 'execute', seat: 'claude', note: '先做 A' })
  await room.whenIdle()
  state = await room.snapshot()
  const job = seen.at(-1)
  assert.deepEqual([job.seat, job.scope, job.access.level], ['claude', 'single', 'write'])
  assert.match(job.text, /Yan 批准了各席商议定稿的方案，现在按方案动手。\nYan 补充：先做 A\n\n【原来的请求】\n怎么做这件事\n\n【定稿的方案（Codex 执笔）】\n1\. 做 A\n2\. 做 B$/)
  assert.equal(state.pendingConsensus, null)
  assert.deepEqual(state.board.tasks.map(task => [task.state, task.consensus ?? null]), [['done', 'executed'], ['done', null]])
  await assert.rejects(command(room, { type: 'consensusact', ref: pending.ref, action: 'execute', seat: '', note: '' }), /已经处理过了/)
})

test('no agreement after the last round: the room stops and Yan decides; a remark from Yan reopens the talk', async t => {
  const directory = await temporary(t)
  let codexAgrees = false
  const { providers, seen } = scripted((seat, input) => seat === 'neon' ? (input.handoffs.length ? '维持原方案。\n立场：同意' : plan('只做 A'))
    : seat === 'claude' ? '立场：同意' : codexAgrees ? '这样可以了。\n立场：同意' : '我认为必须加上回滚步骤。\n立场：修改')
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  for (const seat of seats) await command(room, { type: 'select', seat, ...selection(seat) })
  await command(room, { type: 'consensus', text: '发布流程' })
  await room.whenIdle()
  let state = await room.snapshot()
  assert.equal(seen.length, consensusRounds * 3)
  assert.match(state.events.findLast(e => e.kind === 'consensus').text, /商议了 4 轮还没有一致（Codex 还有不同意见），停下等你决定。/)
  assert.deepEqual([state.pendingConsensus.state, state.pendingConsensus.objecting, state.pendingConsensus.agreeing], ['stalled', ['codex'], ['claude']])
  await assert.rejects(command(room, { type: 'consensusact', ref: state.pendingConsensus.ref, action: 'execute', seat: '', note: '' }), /方案还没有定稿/)
  // Yan adds a remark: two more rounds at most, and every seat sees the remark.
  codexAgrees = true
  await command(room, { type: 'consensusact', ref: state.pendingConsensus.ref, action: 'more', seat: '', note: '回滚先不做，记进后续事项' })
  await room.whenIdle()
  state = await room.snapshot()
  assert.match(seen.at(-1).text, /发布流程\n\n（Yan 看过方案之后的意见，请一并考虑：回滚先不做，记进后续事项）/)
  assert.deepEqual([seen.at(-1).review.round, seen.at(-1).review.max], [5, 6])
  assert.deepEqual([state.pendingConsensus.state, state.pendingConsensus.rounds, state.pendingConsensus.agreeing], ['agreed', 5, ['claude', 'codex']])
  // A settled plan Yan is not happy with goes back with a remark: earlier agreement no longer counts, everyone looks again.
  const before = seen.length
  await command(room, { type: 'consensusact', ref: state.pendingConsensus.ref, action: 'more', seat: '', note: '把监控也写进去' })
  await room.whenIdle()
  state = await room.snapshot()
  assert.deepEqual(seen.slice(before).map(item => item.seat), ['neon', 'claude', 'codex'])
  assert.ok(seen.slice(before).every(item => /请一并考虑：把监控也写进去/.test(item.text) && !/回滚先不做/.test(item.text)))
  assert.deepEqual([state.pendingConsensus.state, state.pendingConsensus.rounds], ['agreed', 6])
  // Settled plans can also be set aside, or sent to the hand-off instead of one seat.
  await command(room, { type: 'consensusact', ref: state.pendingConsensus.ref, action: 'execute', seat: '', note: '' })
  await room.whenIdle()
  state = await room.snapshot()
  assert.match(state.events.findLast(e => e.kind === 'consensus').text, /交给接力执行/)
  assert.equal(state.events.findLast(e => e.kind === 'original').fromConsensus, state.board.tasks[0].id)
})

test('Yan may adopt the latest plan when the seats stay apart, or set the whole thing aside', async t => {
  const directory = await temporary(t)
  const { providers } = scripted((seat, input) => seat === 'neon' ? (input.handoffs.length ? '立场：同意' : plan('方案甲')) : '不同意。\n立场：修改')
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  for (const seat of ['neon', 'claude']) await command(room, { type: 'select', seat, ...selection(seat) })
  await command(room, { type: 'consensus', text: '选哪个' })
  await room.whenIdle()
  let state = await room.snapshot()
  assert.deepEqual([state.pendingConsensus.state, state.pendingConsensus.members], ['stalled', ['neon', 'claude']])
  await command(room, { type: 'consensusact', ref: state.pendingConsensus.ref, action: 'adopt', seat: '', note: '' })
  state = await room.snapshot()
  assert.match(state.events.at(-1).text, /Yan 决定采用 基米氖 的最新一版方案（Claude 还有不同意见）。/)
  assert.equal(state.pendingConsensus.state, 'adopted')
  await command(room, { type: 'consensusact', ref: state.pendingConsensus.ref, action: 'drop', seat: '', note: '' })
  state = await room.snapshot()
  assert.equal(state.pendingConsensus, null)
  assert.deepEqual(state.board.tasks.map(task => [task.state, task.consensus]), [['stopped', 'dropped']])
})

test('a seat can ask everyone to talk something through; the scene can make it the way Yan\'s words are answered', async t => {
  const directory = await temporary(t)
  const { providers, seen } = scripted((seat, input) => input.scope === 'single' ? '这件事要大家定。\n@大家 接口返回值用哪种格式'
    : input.handoffs.length ? '立场：同意' : plan('统一用 JSON'))
  const room = await openRoom({ directory, providers })
  t.after(() => room.close())
  for (const seat of seats) await command(room, { type: 'select', seat, ...selection(seat) })
  // Off unless seats may call on each other.
  await command(room, { type: 'ask', seat: 'claude', text: '格式怎么定' }); await room.whenIdle()
  assert.equal(seen.length, 1)
  await command(room, { type: 'mentions', enabled: true })
  await command(room, { type: 'ask', seat: 'claude', text: '格式怎么定' }); await room.whenIdle()
  let state = await room.snapshot()
  const opened = state.events.find(e => e.kind === 'original' && e.consensus)
  assert.match(opened.text, /^Claude 提出要大家商议：接口返回值用哪种格式$/)
  assert.deepEqual([opened.mentionedBy.seat, opened.members], ['claude', seats])
  assert.equal(state.pendingConsensus.state, 'agreed')
  // In the consensus scene, plain words from Yan open a deliberation among the scene's members.
  await command(room, { type: 'scene', scene: normalizeScene({ ...consensusScene, members: ['claude', 'codex'] }) })
  await command(room, { type: 'say', text: '下一步做什么' }); await room.whenIdle()
  state = await room.snapshot()
  assert.deepEqual(state.events.findLast(e => e.kind === 'original' && e.consensus?.round === 1).members, ['claude', 'codex'])
})

test('what a seat is told while talking a plan through', () => {
  const first = compose({ seat: 'neon', scope: 'consensus', text: '怎么做', handoffs: [], review: { stage: 'consensus', round: 1, max: 4 } })
  assert.match(first, /“商议”（第 1 轮，最多 4 轮）[\s\S]*不要修改文件[\s\S]*立场：修改[\s\S]*立场：同意[\s\S]*【要商议的事】\n怎么做\n\n现在还没有方案：请你先提出第一版完整方案。$/)
  const later = compose({ seat: 'codex', scope: 'consensus', text: '怎么做', review: { stage: 'consensus', round: 2, max: 4 },
    handoffs: [{ seat: 'codex', part: 'plan', text: '1. 做 A' }, { seat: 'claude', part: 'said', text: '少了收尾。\n立场：修改' }] })
  assert.match(later, /【当前方案（Codex 提出，也就是你）】\n1\. 做 A\n\n（这份方案是你提出的：[\s\S]*【这份方案提出之后的发言】\n\[Claude\]: 少了收尾。/)
})

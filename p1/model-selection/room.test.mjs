import assert from 'node:assert/strict'
import test from 'node:test'
import { agents, blockReason, catalog, createRoomPort } from './room.ts'

function memoryStorage() {
  const values = new Map()
  return {
    values,
    writes: 0,
    getItem(key) {
      return values.get(key) ?? null
    },
    setItem(key, value) {
      values.set(key, value)
      this.writes++
    },
  }
}

const choose = (room, agent, choice) =>
  room.dispatch({ type: 'select', agent, choiceId: choice.id })
const send = (room, agent, text, handoff) =>
  room.dispatch({ type: 'send', agent, text, handoff })
const scenario = (room, agent, setting) =>
  room.dispatch({ type: 'scenario', agent, scenario: setting })
const deliveries = room => room.export().entries.filter(entry => entry.kind === 'message')

test('all seats start unselected and sending cannot invent a first selection', () => {
  const room = createRoomPort(memoryStorage())
  for (const agent of agents) {
    assert.equal(room.export().selections[agent], null)
    assert.ok(blockReason(room.export(), agent))
    assert.equal(send(room, agent, '首次离线消息'), false)
    assert.equal(room.export().selections[agent], null)
    const last = room.export().entries.at(-1)
    assert.equal(last.agent, agent)
    assert.equal(last.kind, 'blocked')
    assert.equal(last.choice, null)
  }
  assert.deepEqual(deliveries(room), [])
})

test('consecutive sends keep the explicit model and tier, a later change only affects future sends', () => {
  const room = createRoomPort(memoryStorage())
  const first = catalog.neon[0]
  const next = catalog.neon.find(choice => choice.model !== first.model)
  assert.ok(next, 'The fixture must exercise selecting a different model')
  choose(room, 'neon', first)
  assert.equal(blockReason(room.export(), 'neon'), null)
  assert.equal(send(room, 'neon', '第一条'), true)
  assert.equal(send(room, 'neon', '第二条'), true)
  choose(room, 'neon', next)
  assert.equal(send(room, 'neon', '第三条'), true)
  assert.deepEqual(deliveries(room).map(e => [e.from, e.agent, e.text, e.choice]), [
    ['yan', 'neon', '第一条', first],
    ['yan', 'neon', '第二条', first],
    ['yan', 'neon', '第三条', next],
  ])
})

test('an automatic handoff uses the destination selection without changing either binding', () => {
  const room = createRoomPort(memoryStorage())
  const neon = catalog.neon[0]
  const claude = catalog.claude.at(-1)
  choose(room, 'neon', neon)
  choose(room, 'claude', claude)
  assert.equal(send(room, 'neon', '模拟接力问题', 'claude'), true)
  assert.deepEqual(deliveries(room).map(e => [e.from, e.agent, e.choice]), [
    ['yan', 'neon', neon],
    ['neon', 'claude', claude],
  ])
  assert.deepEqual(room.export().selections, { neon, claude, codex: null })
})

test('changing only the thinking tier keeps the same model with the newly selected tier', () => {
  const room = createRoomPort(memoryStorage())
  const first = catalog.neon.find(option => catalog.neon.some(other =>
    option.model === other.model && option.tier !== other.tier))
  assert.ok(first, 'The fixture needs two selectable tiers of the same model')
  const next = catalog.neon.find(option => option.model === first.model && option.tier !== first.tier)
  choose(room, 'neon', first)
  send(room, 'neon', '原先档位')
  choose(room, 'neon', next)
  send(room, 'neon', '新档位')
  send(room, 'neon', '继续沿用')
  assert.deepEqual(deliveries(room).map(entry => entry.choice), [first, next, next])
})

test('a recipient with no choice cannot borrow the sender model or replay when first selected', () => {
  const room = createRoomPort(memoryStorage())
  choose(room, 'neon', catalog.neon[0])
  assert.equal(send(room, 'neon', '不可以跨席借用模型', 'codex'), true)
  const event = room.export().entries.at(-1)
  assert.deepEqual([event.from, event.agent, event.kind, event.choice], ['neon', 'codex', 'blocked', null])
  assert.deepEqual(deliveries(room).map(entry => entry.agent), ['neon'])
  choose(room, 'codex', catalog.codex[0])
  assert.deepEqual(deliveries(room).map(entry => entry.agent), ['neon'])
})

for (const mode of ['unavailable', 'unsupported', 'unsafe', 'quota']) {
  test(mode + ' stops manual and automatic delivery to the affected seat without substitution', () => {
    const room = createRoomPort(memoryStorage())
    const neon = catalog.neon[0]
    const claude = catalog.claude.at(-1)
    choose(room, 'neon', neon)
    choose(room, 'claude', claude)
    scenario(room, 'claude', mode)
    assert.ok(blockReason(room.export(), 'claude'))
    assert.equal(blockReason(room.export(), 'neon'), null)
    assert.equal(send(room, 'claude', '首席本身应停止', 'neon'), false)
    assert.deepEqual(deliveries(room), [])
    assert.equal(send(room, 'neon', '模拟接力', 'claude'), true)
    const last = room.export().entries.at(-1)
    assert.deepEqual([last.kind, last.from, last.agent, last.choice], ['blocked', 'neon', 'claude', claude])
    assert.deepEqual(room.export().selections.claude, claude)
    scenario(room, 'claude', 'ready')
    assert.deepEqual(deliveries(room).map(entry => entry.agent), ['neon'])
    assert.equal(send(room, 'claude', '手动继续'), true)
    assert.deepEqual(deliveries(room).map(entry => entry.choice), [neon, claude])
  })
}

test('refresh restores the committed bindings and history without generating new deliveries', () => {
  const storage = memoryStorage()
  const first = createRoomPort(storage)
  choose(first, 'neon', catalog.neon[0])
  choose(first, 'codex', catalog.codex.at(-1))
  send(first, 'codex', '刷新前的原文')
  const before = structuredClone(first.export())
  const restored = createRoomPort(storage)
  assert.deepEqual(restored.export(), before)
  assert.equal(send(restored, 'codex', '刷新后的原文'), true)
  assert.deepEqual(deliveries(restored).map(entry => entry.choice), [catalog.codex.at(-1), catalog.codex.at(-1)])
})

for (const [label, change] of [
  ['removed ID', { id: 'retired-test-id', model: 'Archived test model', tier: 'Legacy' }],
  ['reused ID with different tier', { tier: 'Legacy' }],
  ['reused ID with different model', { model: 'Archived test model' }],
]) {
  test('restoring ' + label + ' preserves its name and tier and requires explicit reselection', () => {
    const storage = memoryStorage()
    const first = createRoomPort(storage)
    choose(first, 'neon', catalog.neon[0])
    const [key, json] = [...storage.values.entries()][0]
    const saved = JSON.parse(json)
    const retired = { ...saved.selections.neon, ...change }
    saved.selections.neon = retired
    storage.values.set(key, JSON.stringify(saved))
    const restored = createRoomPort(storage)
    assert.deepEqual(restored.export().selections.neon, retired)
    assert.ok(blockReason(restored.export(), 'neon'))
    assert.equal(send(restored, 'neon', '保留该型号'), false)
    assert.deepEqual(restored.export().selections.neon, retired)
    assert.deepEqual(deliveries(restored), [])
    choose(restored, 'neon', catalog.neon[0])
    assert.deepEqual(deliveries(restored), [])
    assert.equal(send(restored, 'neon', '已手动重选'), true)
  })
}

test('a failed storage commit leaves the last published and persisted state intact', () => {
  const storage = memoryStorage()
  const room = createRoomPort(storage)
  choose(room, 'neon', catalog.neon[0])
  const before = structuredClone(room.export())
  let notifications = 0
  room.subscribe(() => { notifications++ })
  storage.setItem = () => { throw new Error('test storage full') }
  assert.throws(() => send(room, 'neon', '未提交消息'))
  assert.deepEqual(room.export(), before)
  assert.deepEqual(createRoomPort(storage).export(), before)
  assert.equal(notifications, 0)
})

test('invalid saved data cannot silently reset the room or replace a stored choice', () => {
  const storage = memoryStorage()
  choose(createRoomPort(storage), 'neon', catalog.neon[0])
  const [[key, raw]] = storage.values
  const saved = JSON.parse(raw)
  for (const invalid of ['{', JSON.stringify({ ...saved, selections: { ...saved.selections, neon: 23 } })]) {
    storage.values.set(key, invalid)
    const before = storage.writes
    assert.throws(() => createRoomPort(storage))
    assert.equal(storage.getItem(key), invalid)
    assert.equal(storage.writes, before)
  }
})

test('read-only exports and stale writers preserve a committed selection and original', () => {
  const saved = memoryStorage()
  const room = createRoomPort(saved), stale = createRoomPort(saved)
  choose(room,'neon',catalog.neon[0])
  send(room,'neon','original')
  assert.throws(() => { room.export().entries[0].text = 'changed' }, TypeError)
  assert.throws(() => choose(stale,'neon',catalog.neon[1]), /变化/)
  assert.deepEqual(createRoomPort(saved).export(),room.export())
})

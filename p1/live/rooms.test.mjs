import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRoom } from './room.mjs'
import { openRoomSet } from './rooms.mjs'
import { createRelayFixture, fixtureSelections } from './wire-test/relay-fixture.mjs'

async function setup(t, providers = createRelayFixture().providers) {
  const directory = await mkdtemp(join(tmpdir(), 'airoom-rooms-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const open = dir => openRoom({ directory: dir, mode: 'protocol-fixture', providers })
  return { directory, open, providers }
}
const act = async (set, cmd) => set.current().dispatch({ ...cmd, revision: (await set.current().snapshot()).revision })

test('the first room is the ledger already in the state folder; a new room starts empty with the same seat settings', async t => {
  const { directory, open } = await setup(t)
  let set = await openRoomSet({ directory, open })
  for (const [seat, choice] of Object.entries(fixtureSelections)) await act(set, { type: 'select', seat, ...choice })
  await act(set, { type: 'credits', seat: 'codex', allow: true })
  await act(set, { type: 'auto', seat: 'claude', enabled: true })
  await act(set, { type: 'access', seat: 'neon', level: 'read' })
  await act(set, { type: 'mentions', enabled: true })
  await act(set, { type: 'roles', preset: 'pair' })
  await act(set, { type: 'router', seat: 'codex', model: 'gpt-5.4-mini', effort: 'low' })
  await act(set, { type: 'ask', seat: 'claude', text: 'in the first room' })
  await set.current().whenIdle()
  assert.ok(existsSync(join(directory, 'room.sqlite')))
  const first = await set.snapshot()
  assert.deepEqual([first.roomId, first.rooms.list.map(r => r.name)], ['first', ['第一个房间']])
  await assert.rejects(set.create(''), /1 到 40 个字/)
  await set.create('日常')
  const fresh = await set.snapshot()
  assert.notEqual(fresh.roomId, 'first')
  assert.deepEqual(fresh.selections, fixtureSelections)
  assert.deepEqual([fresh.credits.codex, fresh.auto.claude, fresh.access.neon, fresh.mentions], [true, true, 'read', true])
  assert.deepEqual([fresh.roles.preset, fresh.roles.order, fresh.router], ['pair', ['claude', 'codex'], { seat: 'codex', model: 'gpt-5.4-mini', effort: 'low' }])
  assert.equal(fresh.events.filter(e => ['original', 'artifact'].includes(e.kind)).length, 0)
  assert.equal(fresh.workspaceInUse, join(directory, 'rooms', fresh.roomId, 'workspace'))
  await set.close()
  set = await openRoomSet({ directory, open })
  t.after(() => set.close())
  assert.equal((await set.snapshot()).roomId, fresh.roomId)
  await set.switchTo('first')
  const back = await set.snapshot()
  assert.equal(back.events.find(e => e.kind === 'original').text, 'in the first room')
  await assert.rejects(set.switchTo('nope'), /找不到这个房间/)
  const saved = JSON.parse(await readFile(join(directory, 'rooms.json'), 'utf8'))
  assert.deepEqual([saved.current, saved.rooms.length], ['first', 2])
})

test('a task goes on in the room Yan left; every room is open in the background and says what it is doing', async t => {
  const fixture = createRelayFixture()
  let release
  const original = fixture.providers.claude.execute
  fixture.providers.claude.execute = async input => { if (input.text === 'slow') await new Promise(r => { release = r }); return original(input) }
  const { directory, open } = await setup(t, fixture.providers)
  const set = await openRoomSet({ directory, open })
  t.after(() => set.close())
  for (const [seat, choice] of Object.entries(fixtureSelections)) await act(set, { type: 'select', seat, ...choice })
  await act(set, { type: 'ask', seat: 'claude', text: 'slow' })
  await act(set, { type: 'ask', seat: 'codex', text: 'waiting in line' })
  while (!release) await new Promise(r => setTimeout(r, 5))
  const firstRoom = set.current()
  // Leaving is allowed now: a new room opens beside the busy one.
  await set.create('别处')
  const away = await set.snapshot()
  assert.notEqual(away.roomId, 'first')
  const left = away.rooms.list.find(room => room.id === 'first').status
  assert.deepEqual([left.open, left.busy, left.task.state, left.task.seat, left.queue], [true, true, 'running', 'claude', 1])
  assert.deepEqual(away.rooms.list.find(room => room.id === away.roomId).status.busy, false)
  // Something asked in the new room is answered while the first room's task is still held up.
  await act(set, { type: 'ask', seat: 'claude', text: 'meanwhile' })
  await set.current().whenIdle()
  assert.equal((await set.snapshot()).events.filter(e => e.kind === 'artifact').length, 1)
  assert.equal(firstRoom.status().busy, true)
  // The first room finishes its task and its queue on its own.
  release()
  await firstRoom.whenIdle()
  assert.deepEqual([firstRoom.status().busy, firstRoom.status().queue], [false, 0])
  await set.switchTo('first')
  const back = await set.snapshot()
  assert.deepEqual(back.events.filter(e => e.kind === 'artifact').map(e => e.seat), ['claude', 'codex'])
  // Search reads the open rooms directly.
  assert.deepEqual((await set.search('meanwhile')).map(hit => [hit.room, hit.kind])[0], ['别处', 'original'])
  assert.ok((await set.search('slow')).every(hit => hit.room === '第一个房间'))
})

test('after a restart the other rooms open in the background too, and a webhook reaches the room that owns it', async t => {
  const { directory, open } = await setup(t)
  let set = await openRoomSet({ directory, open })
  for (const [seat, choice] of Object.entries(fixtureSelections)) await act(set, { type: 'select', seat, ...choice })
  await act(set, { type: 'triggersave', trigger: { id: 'hook1', name: '构建完成', kind: 'webhook', text: '构建跑完了，看一下结果', target: 'claude', enabled: true, secret: 'S'.repeat(32) } })
  await set.create('别处')
  await set.close()
  set = await openRoomSet({ directory, open })
  t.after(() => set.close())
  await set.whenAllOpen()
  const now = await set.snapshot()
  assert.notEqual(now.roomId, 'first')
  assert.deepEqual(now.rooms.list.map(room => room.status.open), [true, true])
  assert.equal(now.rooms.list.find(room => room.id === 'first').status.triggers, 1)
  // The room on screen is not the one with the trigger; the call still lands in the right room.
  assert.equal(await set.hook('X'.repeat(32), ''), null)
  assert.deepEqual(await set.hook('S'.repeat(32), 'exit 0'), { ok: true, name: '构建完成' })
  const first = set.opened().find(room => room.events().some(e => e.kind === 'triggered'))
  await first.whenIdle()
  const events = first.events()
  assert.match(events.find(e => e.kind === 'triggered').text, /事件触发“构建完成”（本机 webhook）/)
  assert.match(events.find(e => e.kind === 'original').text, /构建跑完了，看一下结果[\s\S]*来自本机脚本[\s\S]*exit 0/)
  assert.equal(events.filter(e => e.kind === 'artifact').length, 1)
  // Fired again at once: refused, so a script in a loop cannot flood the room.
  assert.equal((await set.hook('S'.repeat(32), '')).ok, false)
})

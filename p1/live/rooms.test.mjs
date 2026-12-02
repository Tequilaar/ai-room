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

test('a room with a task in progress cannot be left until it ends or is aborted', async t => {
  const fixture = createRelayFixture()
  let release
  const original = fixture.providers.claude.execute
  fixture.providers.claude.execute = async input => { await new Promise(r => { release = r }); return original(input) }
  const { directory, open } = await setup(t, fixture.providers)
  const set = await openRoomSet({ directory, open })
  t.after(() => set.close())
  for (const [seat, choice] of Object.entries(fixtureSelections)) await act(set, { type: 'select', seat, ...choice })
  await act(set, { type: 'ask', seat: 'claude', text: 'slow' })
  while (!release) await new Promise(r => setTimeout(r, 5))
  await assert.rejects(set.create('别处'), /有任务在进行/)
  release()
  await set.current().whenIdle()
  await set.create('别处')
  assert.equal((await set.snapshot()).rooms.list.length, 2)
})

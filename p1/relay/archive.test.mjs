import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { createRoomPort } from './engine.ts'
import { agents, catalog, sample } from './contract.ts'
import { decodeArchive, encodeArchive } from './archive.ts'

function localRoom() {
  const data = new Map()
  const room = createRoomPort({ getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) })
  for (const agent of agents) room.dispatch({ type: 'select', agent, choiceId: catalog[agent][0].id })
  return room
}
function start(room, text = sample, plan = 'normal') {
  assert.ok(room.dispatch({ type: 'start', plan, text, expectSeq: room.export().events.at(-1)?.seq ?? 0 }))
  return room.export().task.id
}
function runToStop(room) {
  let count = 0
  for (let view = room.export(); ['ready', 'dispatched', 'executed'].includes(view.task.status); view = room.export()) {
    assert.ok(++count <= 25, 'Unexpected number of simulated transitions')
    assert.ok(room.dispatch({ type: 'tick', taskId: view.task.id, expectSeq: view.events.at(-1).seq }))
  }
}
const encode = (room, id) => encodeArchive(room.export().events, id)
function repack(text, mutate) {
  const [header, ...events] = text.trimEnd().split('\n').map(line => JSON.parse(line))
  mutate(events, header)
  const body = events.map(e => JSON.stringify(e) + '\n').join('')
  header.sha256 = createHash('sha256').update(body).digest('hex')
  return JSON.stringify(header) + '\n' + body
}

test('two independent task archives contain only their original events and remain stable on re-export', async () => {
  const room = localRoom()
  const first = start(room)
  runToStop(room)
  const one = await encode(room, first)
  const second = start(room, '另一条本地模拟消息')
  runToStop(room)
  const two = await encode(room, second)
  assert.equal(await encode(room, first), one)
  assert.ok(!one.includes('另一条本地模拟消息'))
  for (const [id, file] of [[first, one], [second, two]]) {
    const archived = await decodeArchive(file)
    assert.equal(archived.taskId, id)
    assert.deepEqual(archived.events, room.export().events.filter(e => e.task_id === id))
    assert.equal(archived.events.filter(e => e.kind === 'artifact').length, 3)
    assert.equal(archived.events.at(-1).kind, 'complete')
  }
})

test('pending, interrupted and aborted tasks can be inspected without resuming or filling gaps', async () => {
  const room = localRoom()
  const id = start(room, sample, 'unknown')
  runToStop(room)
  const snapshot = structuredClone(room.export())
  const pending = await decodeArchive(await encode(room, id))
  assert.equal(pending.events.at(-1).kind, 'interrupted')
  assert.deepEqual(snapshot, room.export())
  room.dispatch({ type: 'abort', taskId: id, expectSeq: snapshot.events.at(-1).seq })
  const aborted = await decodeArchive(await encode(room, id))
  assert.equal(aborted.events.at(-1).kind, 'abort')
  assert.deepEqual(aborted.events.slice(0, pending.events.length), pending.events)
})

test('digest, per-task references, route binding, stage order and receipt causality are checked on open', async () => {
  const room = localRoom()
  const id = start(room)
  runToStop(room)
  const sound = await encode(room, id)
  await assert.rejects(decodeArchive(sound.slice(0, -1)))
  await assert.rejects(decodeArchive(sound.replace(sample, 'changed')))
  for (const mutate of [
    rows => { rows[0].actor = 'system' },
    rows => { rows[1].task_id = 'another-task' },
    rows => { rows.at(-1).refs = ['evt-9999'] },
    rows => { rows.find(e => e.kind === 'artifact').choice.tier = 'different' },
    rows => { rows.find(e => e.kind === 'handoff').handoff_refs = [] },
    rows => { rows.find(e => e.kind === 'receipt').refs = [rows[0].event_id] },
    rows => { rows.find(e => e.kind === 'receipt').agent = 'codex' },
    (rows, header) => { header.event_count++ },
  ]) await assert.rejects(decodeArchive(repack(sound, mutate)))
})

test('decision and review records cannot be removed to present an unapproved or unreconciled completion', async () => {
  for (const [plan, action, required] of [
    ['decision', 'approve', 'decision'], ['lost_receipt', 'resume', 'resume'],
  ]) {
    const room = localRoom()
    const id = start(room, sample, plan)
    runToStop(room)
    assert.ok(room.dispatch({ type: action, taskId: id, expectSeq: room.export().events.at(-1).seq }))
    runToStop(room)
    const sound = await encode(room, id)
    assert.equal((await decodeArchive(sound)).events.at(-1).kind, 'complete')
    const changed = repack(sound, (rows, header) => {
      rows.splice(rows.findIndex(e => e.kind === required), 1)
      header.event_count--
    })
    await assert.rejects(decodeArchive(changed))
  }
})

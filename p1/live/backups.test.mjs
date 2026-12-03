import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openRoom } from './room.mjs'
import { createBackups, keepDays } from './backups.mjs'

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'airoom-backup-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  return directory
}
const providers = Object.fromEntries(['neon', 'claude', 'codex'].map(seat => [seat, { inspect: async () => ({ state: 'ready', code: 'fixture', reason: '', facts: {} }) }]))

test('once a day each open room writes a full copy of its ledger, readable on its own; fourteen days are kept', async t => {
  const root = await temporary(t)
  const state = join(root, 'state')
  mkdirSync(state)
  writeFileSync(join(state, 'rooms.json'), '{"current":"first"}')
  const room = await openRoom({ directory: join(state, 'one'), providers })
  t.after(() => room.close())
  await room.dispatch({ type: 'remember', revision: (await room.snapshot()).revision, text: '备份测试的记忆' })
  let clock = new Date('2026-12-03T08:00:00Z')
  const target = join(root, 'backups')
  const logged = []
  const backups = createBackups({ stateDirectory: state, target, rooms: () => [{ id: 'first', room }, { id: '../bad', room }], now: () => clock, log: (kind, detail) => logged.push(kind) })
  const made = await backups.run()
  assert.deepEqual([made.rooms, readdirSync(target)], [1, ['2026-12-03']])
  const copy = new DatabaseSync(join(target, '2026-12-03', 'first.sqlite'), { readOnly: true })
  const bodies = copy.prepare('select body from events').all().map(row => JSON.parse(row.body))
  copy.close()
  assert.ok(bodies.some(event => event.kind === 'memory' && event.note === '备份测试的记忆'))
  assert.ok(existsSync(join(target, '2026-12-03', 'rooms.json')))
  // Within a day, nothing more is written.
  clock = new Date('2026-12-03T20:00:00Z')
  assert.equal(await backups.run(), null)
  // Day by day, only the last fourteen stay.
  for (let i = 1; i <= keepDays + 3; i++) { clock = new Date(Date.parse('2026-12-03T08:00:00Z') + i * 86400000 + 1000); await backups.run() }
  const days = readdirSync(target).sort()
  assert.equal(days.length, keepDays)
  assert.equal(days.at(-1), '2026-12-20')
  assert.ok(!days.some(name => name.endsWith('.partial')))
  assert.ok(logged.includes('backup'))
})

test('a copy elsewhere goes along when Yan names a folder; a room that cannot be copied does not stop the others', async t => {
  const root = await temporary(t)
  const state = join(root, 'state')
  mkdirSync(state)
  const room = await openRoom({ directory: join(state, 'one'), providers })
  t.after(() => room.close())
  const broken = { backupTo() { throw new Error('locked') } }
  const logged = []
  const backups = createBackups({ stateDirectory: state, target: join(root, 'backups'), also: join(root, 'elsewhere'),
    rooms: () => [{ id: 'broken', room: broken }, { id: 'first', room }], now: () => new Date('2026-12-03T08:00:00Z'), log: kind => logged.push(kind) })
  const made = await backups.run()
  assert.equal(made.rooms, 1)
  assert.ok(existsSync(join(root, 'elsewhere', '2026-12-03', 'first.sqlite')))
  assert.ok(logged.includes('backup-room-failed'))
})

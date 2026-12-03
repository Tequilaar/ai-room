import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServiceLog, installGuards } from './log.mjs'
import { buildInfo, legacyStateDirectories, moveLegacyState } from './paths.mjs'

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'airoom-log-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  return directory
}

test('the service log is one line per entry, private, and moves old lines aside when it grows', async t => {
  const directory = await temporary(t)
  const file = join(directory, 'logs', 'service.log')
  const log = createServiceLog(file, { maxBytes: 200, now: () => new Date('2026-12-02T20:00:00Z') })
  log.write('started', 'pid 1')
  log.write('unhandled-rejection', new Error('boom\nsecond line'))
  const lines = (await readFile(file, 'utf8')).trim().split('\n')
  assert.equal(lines.length, 2)
  assert.equal(lines[0], '2026-12-02T20:00:00.000Z started pid 1')
  assert.match(lines[1], /^2026-12-02T20:00:00\.000Z unhandled-rejection Error: boom ⏎ second line/)
  for (let i = 0; i < 5; i++) log.write('filler', 'x'.repeat(80))
  assert.ok(existsSync(join(directory, 'logs', 'service.1.log')))
})

test('a failed promise nobody waited for is logged and the service goes on; a thrown error is logged and stops it cleanly', async t => {
  const directory = await temporary(t)
  const log = createServiceLog(join(directory, 'service.log'))
  const target = new EventEmitter()
  const exits = [], said = []
  let stopped = 0
  const remove = installGuards(log, { target, stop: async () => { stopped++ }, exit: code => exits.push(code), say: text => said.push(text) })
  target.emit('unhandledRejection', new Error('lost promise'))
  assert.deepEqual([exits, stopped], [[], 0])
  assert.match(await readFile(log.file, 'utf8'), /unhandled-rejection Error: lost promise/)
  target.emit('uncaughtException', new Error('broken'))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual([exits, stopped], [[1], 1])
  assert.match(said[0], /没有处理的错误，已停止：broken[\s\S]*service\.log/)
  assert.match(await readFile(log.file, 'utf8'), /uncaught-exception Error: broken/)
  remove()
  assert.equal(target.listenerCount('unhandledRejection') + target.listenerCount('uncaughtException'), 0)
})

test('the state folder moves once from beside the code to its own place, by renaming; nothing is merged or overwritten', async t => {
  const root = await temporary(t)
  const code = join(root, 'project', 'p1', 'live')
  const old = join(code, 'state')
  mkdirSync(join(old, 'seats', 'neon'), { recursive: true })
  writeFileSync(join(old, 'rooms.json'), '{}')
  writeFileSync(join(old, 'seats', 'neon', 'kept'), 'x')
  const target = join(root, 'support', 'state')
  assert.deepEqual(moveLegacyState({ target, sources: [old], overridden: true }), { kept: true })
  assert.deepEqual(moveLegacyState({ target, sources: [old], overridden: false }), { moved: old })
  assert.ok(!existsSync(old) && existsSync(join(target, 'seats', 'neon', 'kept')))
  assert.deepEqual(moveLegacyState({ target, sources: [old], overridden: false }), { kept: true })
  // Both exist: the new one is used, the old one is left as it is.
  mkdirSync(old, { recursive: true }); writeFileSync(join(old, 'room.sqlite'), '')
  assert.deepEqual(moveLegacyState({ target, sources: [old], overridden: false }), { conflict: old })
  assert.ok(existsSync(join(old, 'room.sqlite')))
  // A room still open in the old place is never moved from under it.
  rmSync(target, { recursive: true, force: true })
  writeFileSync(join(old, 'running.json'), JSON.stringify({ pid: process.ppid, entry: 'http://127.0.0.1:1/#room=x' }))
  const busy = moveLegacyState({ target, sources: [old], overridden: false })
  assert.equal(busy.failed, old)
  assert.match(busy.reason, /还开着/)
  assert.ok(existsSync(join(old, 'room.sqlite')) && !existsSync(target))
  // A folder without rooms in it is not a state folder.
  assert.deepEqual(moveLegacyState({ target: join(root, 'elsewhere'), sources: [join(root, 'project')], overridden: false }), { kept: true })
  // The copy inside the app knows which project it was built from.
  const bundle = join(root, 'bundle')
  mkdirSync(bundle)
  writeFileSync(join(bundle, 'build-info.json'), JSON.stringify({ source: code, commit: 'abc1234', builtAt: '2026-12-02T20:00:00Z' }))
  assert.deepEqual(buildInfo(bundle), { source: code, commit: 'abc1234', builtAt: '2026-12-02T20:00:00Z' })
  assert.deepEqual(legacyStateDirectories(bundle), [join(bundle, 'state'), join(code, 'state')])
  assert.equal(buildInfo(root), null)
})

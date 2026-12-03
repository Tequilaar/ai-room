import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSnapshots } from './snapshots.mjs'

test('a turn is undone file by file; later edits are reported before anything is overwritten', async t => {
  const root = await mkdtemp(join(tmpdir(), 'airoom-snap-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const folder = join(root, 'workspace')
  mkdirSync(join(folder, 'node_modules'), { recursive: true })
  writeFileSync(join(folder, 'keep.txt'), 'one\n')
  writeFileSync(join(folder, 'gone.txt'), 'old\n')
  writeFileSync(join(folder, 'node_modules', 'big.js'), 'ignored\n')
  const snaps = createSnapshots(join(root, 'snapshots.git'))
  const before = await snaps.take(folder, 'before')
  writeFileSync(join(folder, 'keep.txt'), 'two\n')
  writeFileSync(join(folder, 'new.txt'), 'new\n')
  rmSync(join(folder, 'gone.txt'))
  writeFileSync(join(folder, 'node_modules', 'big.js'), 'still ignored\n')
  const after = await snaps.take(folder, 'after')
  const files = await snaps.changes(folder, before, after)
  assert.deepEqual(files.sort((a, b) => a.path.localeCompare(b.path)), [
    { status: 'D', path: 'gone.txt' }, { status: 'M', path: 'keep.txt' }, { status: 'A', path: 'new.txt' }])
  assert.deepEqual(await snaps.edited(folder, after, files), [])
  writeFileSync(join(folder, 'keep.txt'), 'three\n')
  writeFileSync(join(folder, 'gone.txt'), 'back\n')
  assert.deepEqual((await snaps.edited(folder, after, files)).sort(), ['gone.txt', 'keep.txt'])
  await snaps.restore(folder, before, files)
  assert.equal(readFileSync(join(folder, 'keep.txt'), 'utf8'), 'one\n')
  assert.equal(readFileSync(join(folder, 'gone.txt'), 'utf8'), 'old\n')
  assert.equal(existsSync(join(folder, 'new.txt')), false)
  assert.equal(existsSync(join(folder, '.git')), false)
  await assert.rejects(snaps.restore(folder, before, [{ status: 'A', path: '../outside.txt' }]), /path_outside_folder/)
})

test('big files are left out of snapshots and counted; odd file names are excluded literally', async t => {
  const root = await mkdtemp(join(tmpdir(), 'airoom-snap-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const folder = join(root, 'course')
  mkdirSync(join(folder, 'videos [2026]'), { recursive: true })
  writeFileSync(join(folder, 'notes.md'), 'small\n')
  writeFileSync(join(folder, 'videos [2026]', 'lecture *1.bin'), Buffer.alloc(3000, 1))
  writeFileSync(join(folder, 'videos [2026]', 'short.txt'), 'kept\n')
  const snaps = createSnapshots(join(root, 'snapshots.git'))
  const first = await snaps.takeDetailed(folder, 'before', { limit: 2048 })
  assert.equal(first.skipped, 1)
  writeFileSync(join(folder, 'notes.md'), 'changed\n')
  writeFileSync(join(folder, 'videos [2026]', 'lecture *1.bin'), Buffer.alloc(3000, 2))
  writeFileSync(join(folder, 'videos [2026]', 'short.txt'), 'kept too\n')
  const second = await snaps.takeDetailed(folder, 'after', { limit: 2048 })
  // The big file is not in either snapshot, so its change is not listed (and cannot be undone).
  assert.deepEqual((await snaps.changes(folder, first.id, second.id)).map(file => file.path).sort(), ['notes.md', 'videos [2026]/short.txt'])
  // Without the limit it would have been.
  const all = await snaps.takeDetailed(folder, 'all')
  assert.equal(all.skipped, 0)
  assert.ok((await snaps.changes(folder, second.id, all.id)).some(file => file.path === 'videos [2026]/lecture *1.bin'))
})

test('snapshots are forgotten after thirty days; the ones still kept go on working', async t => {
  const root = await mkdtemp(join(tmpdir(), 'airoom-snap-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const folder = join(root, 'workspace')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'a.txt'), 'one\n')
  const snaps = createSnapshots(join(root, 'snapshots.git'))
  assert.equal(await snaps.prune(), 0)
  const before = await snaps.take(folder, 'before')
  writeFileSync(join(folder, 'a.txt'), 'two\n')
  const after = await snaps.take(folder, 'after')
  // Nothing is old yet.
  assert.equal(await snaps.prune(), 0)
  assert.deepEqual(await snaps.changes(folder, before, after), [{ status: 'M', path: 'a.txt' }])
  // Forty days on, both are dropped and the space is freed: asking for them fails instead of answering wrongly.
  assert.equal(await snaps.prune({ now: Date.now() + 40 * 24 * 60 * 60 * 1000 }), 2)
  await assert.rejects(snaps.changes(folder, before, after))
  // New snapshots are taken as before.
  const later = await snaps.take(folder, 'later')
  writeFileSync(join(folder, 'a.txt'), 'three\n')
  const last = await snaps.take(folder, 'last')
  assert.deepEqual(await snaps.changes(folder, later, last), [{ status: 'M', path: 'a.txt' }])
})

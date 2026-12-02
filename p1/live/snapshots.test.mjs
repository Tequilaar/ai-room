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

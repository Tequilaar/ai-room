import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { announce, runningRoom } from './running.mjs'

test('a second entry finds the running room only while the process that announced it is alive', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'airoom-running-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const other = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'])
  t.after(() => other.kill())
  const entry = 'http://127.0.0.1:4321/#room=abc_DEF-123'
  const withdraw = announce(directory, entry, other.pid)
  assert.equal(statSync(join(directory, 'running.json')).mode & 0o777, 0o600)
  assert.deepEqual(runningRoom(directory), { pid: other.pid, entry })
  announce(directory, 'http://example.com/#room=x', other.pid)
  assert.equal(runningRoom(directory), null)
  announce(directory, entry, other.pid)
  other.kill()
  await new Promise(resolve => other.once('exit', resolve))
  assert.equal(runningRoom(directory), null)
  withdraw()
  assert.equal(existsSync(join(directory, 'running.json')), false)
  assert.equal(runningRoom(join(directory, 'missing')), null)
})

test('a ledger held by another process is named, with what that process is', async t => {
  const { lockHolders, describeHolders } = await import('./running.mjs')
  const { mkdtempSync, rmSync, writeFileSync, mkdirSync } = await import('node:fs')
  const { spawn } = await import('node:child_process')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const directory = mkdtempSync(join(tmpdir(), 'airoom-holder-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  assert.deepEqual(lockHolders(directory), [])
  mkdirSync(join(directory, 'rooms', 'r-1'), { recursive: true })
  writeFileSync(join(directory, 'rooms', 'r-1', 'room.lock'), '')
  // A process keeping the second room's lock open.
  const child = spawn(process.execPath, ['-e', 'const fs=require("fs");const fd=fs.openSync(process.argv[1],"r");setInterval(()=>{},1000)', join(directory, 'rooms', 'r-1', 'room.lock')], { stdio: 'ignore' })
  t.after(() => child.kill())
  await new Promise(resolve => setTimeout(resolve, 400))
  const holders = lockHolders(directory)
  assert.deepEqual(holders.map(item => item.pid), [child.pid])
  assert.match(holders[0].command, /node/)
  assert.match(describeHolders(holders), new RegExp('进程 ' + child.pid + '（.*node'))
  assert.match(describeHolders([]), /没查到是哪一个/)
})

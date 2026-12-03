import test from 'node:test'
import assert from 'node:assert/strict'
import { createWatchdog } from './watchdog.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('a turn is given up after a silence, not after a fixed time: every frame gives it the idle time again', async () => {
  const reasons = []
  const dog = createWatchdog({ idleMs: 60, maxMs: 5000, expire: reason => reasons.push(reason) })
  dog.start()
  for (let i = 0; i < 6; i++) { await wait(30); dog.touch() }
  assert.deepEqual(reasons, [])
  await wait(120)
  assert.equal(reasons.length, 1)
  assert.match(reasons[0], /等待回复超时/)
  dog.touch(); dog.start()
  await wait(100)
  assert.equal(reasons.length, 1)
})

test('there is still a longest time in all, and waiting for Yan counts for neither limit', async () => {
  const reasons = []
  const dog = createWatchdog({ idleMs: 5000, maxMs: 600, expire: reason => reasons.push(reason) })
  dog.start()
  await wait(100)
  dog.pause()
  // Far longer than the limit, but paused: nothing happens.
  await wait(900)
  assert.deepEqual(reasons, [])
  dog.start()
  await wait(150)
  assert.deepEqual(reasons, [])
  await wait(700)
  assert.equal(reasons.length, 1)
  assert.match(reasons[0], /最长时限/)
  const quiet = createWatchdog({ idleMs: 30, maxMs: 30, expire: reason => reasons.push(reason) })
  quiet.start(); quiet.stop()
  await wait(60)
  assert.equal(reasons.length, 1)
})

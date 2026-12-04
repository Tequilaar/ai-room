import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { makeHandler } from './host.mjs'
import { openProfile } from './profile.mjs'
import { openRoom, rolePresets } from './room.mjs'
import { createRelayFixture, fixtureSelections } from './wire-test/relay-fixture.mjs'

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)])

test('shared settings: names, scenes with one-character keys, model sets and pictures', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'airoom-profile-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  let profile = openProfile(directory, rolePresets)
  const view = profile.view()
  assert.deepEqual(view.scenes.map(scene => scene.key), ['1', '2', '3', '4', '5', '6', '7', '8', '9', 's', '0'])
  assert.deepEqual(view.scenes.slice(0, 2).map(scene => scene.mode), ['chat', 'round'])
  profile.rename('codex', '白龙')
  assert.throws(() => profile.rename('claude', '白龙'), /已经被别的席位用了/)
  assert.throws(() => profile.rename('claude', 'a b'), /不能有空格/)
  assert.throws(() => profile.saveScene({ ...view.scenes[0], id: 'mine', key: '1', name: '我的' }), /序号 1 已经被别的情景用了/)
  assert.throws(() => profile.saveScene({ ...view.scenes[0], id: 'mine', key: 'ab', name: '我的' }), /不完整或格式不对/)
  profile.saveScene({ ...view.scenes[0], id: 'mine', key: 'a', name: '我的闲聊', personas: { claude: '说话简洁。' }, models: { claude: { model: 'claude-haiku-5-5', effort: 'low' } } })
  profile.saveCombo({ id: 'cheap', name: '省钱', models: { claude: { model: 'claude-haiku-5-5', effort: 'low' } } })
  assert.throws(() => profile.setPicture('neon', 'image/png', Buffer.from('not a picture')), /只能是 PNG/)
  profile.setPicture('neon', 'image/png', png)
  // Everything survives reopening.
  profile = openProfile(directory, rolePresets)
  assert.equal(profile.names().codex, '白龙')
  assert.equal(profile.sceneByKey('a').personas.claude, '说话简洁。')
  assert.equal(profile.view().combos[0].name, '省钱')
  assert.equal(profile.view().pictures.neon, true)
  assert.ok(readFileSync(profile.picture('neon').path).equals(png))
  profile.resetPicture('neon')
  assert.equal(profile.picture('neon').own, false)
  assert.ok(existsSync(profile.picture('neon').path))
  profile.deleteScene('mine')
  assert.equal(profile.sceneByKey('a'), null)
})

test('the page can apply a stored scene by id, rename a seat and upload a picture; the room shows the display name', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'airoom-profile-host-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const profile = openProfile(directory, rolePresets)
  const fixture = createRelayFixture()
  const room = await openRoom({ directory, mode: 'protocol-fixture', providers: fixture.providers, profile })
  t.after(() => room.close())
  const origin = 'http://127.0.0.1:9'
  const handle = makeHandler(room, origin, 'token', profile)
  const call = (body, extra = {}) => handle({ method: 'POST', path: '/api/room', host: '127.0.0.1:9', callerOrigin: origin, authorization: 'Bearer token',
    contentType: 'application/json', body: JSON.stringify(body), ...extra })
  let state = JSON.parse((await call({ type: 'name', seat: 'codex', name: '白龙', revision: 0 })).body)
  assert.equal(state.profile.names.codex, '白龙')
  for (const [seat, choice] of Object.entries(fixtureSelections)) state = JSON.parse((await call({ type: 'select', seat, ...choice, revision: state.revision })).body)
  state = JSON.parse((await call({ type: 'scene', id: 'plan-build-review', revision: state.revision })).body)
  assert.equal(state.scene.mode, 'relay')
  assert.match(state.events.at(-1).text, /切换到情景 3：需求 → 执行 → 验收（接力）/)
  const upload = await handle({ method: 'POST', path: '/api/avatar?seat=claude', host: '127.0.0.1:9', callerOrigin: origin, authorization: 'Bearer token',
    contentType: 'image/png', raw: png })
  assert.equal(upload.status, 200)
  assert.equal(JSON.parse(upload.body).profile.pictures.claude, true)
  const picture = await handle({ method: 'GET', path: '/avatars/claude?v=1', host: '127.0.0.1:9' })
  assert.deepEqual([picture.status, picture.type], [200, 'image/png'])
  assert.equal((await handle({ method: 'GET', path: '/avatars/neon', host: '127.0.0.1:9' })).type, 'image/svg+xml')
  assert.equal((await handle({ method: 'POST', path: '/api/avatar?seat=claude', host: '127.0.0.1:9', callerOrigin: origin, authorization: 'Bearer wrong',
    contentType: 'image/png', raw: png })).status, 401)
  state = JSON.parse((await call({ type: 'say', text: '@白龙 看一下', revision: state.revision })).body)
  await room.whenIdle()
  state = JSON.parse((await handle({ method: 'GET', path: '/api/room', host: '127.0.0.1:9', authorization: 'Bearer token' })).body)
  assert.equal(state.events.findLast(e => e.kind === 'original').seat, 'codex')
  assert.equal(fixture.trace.at(-1).seat, 'codex')
})

test('a built-in scene added later is offered once to a folder set up before it, and stays deleted if Yan deletes it', async t => {
  const { mkdtemp, rm, readFile, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const directory = await mkdtemp(join(tmpdir(), 'airoom-profile-seed-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  let profile = openProfile(directory, rolePresets)
  profile.rename('codex', '白龙')
  // As a folder from before the consensus scene existed: saved without it, and without the record of what was offered.
  const saved = JSON.parse(await readFile(join(directory, 'profile.json'), 'utf8'))
  delete saved.seeded
  saved.scenes = saved.scenes.filter(scene => scene.id !== 'consensus')
  await writeFile(join(directory, 'profile.json'), JSON.stringify(saved))
  profile = openProfile(directory, rolePresets)
  assert.deepEqual(profile.view().scenes.filter(scene => scene.mode === 'consensus').map(scene => [scene.id, scene.key]), [['consensus', 's']])
  profile.deleteScene('consensus')
  profile = openProfile(directory, rolePresets)
  assert.equal(profile.view().scenes.some(scene => scene.id === 'consensus'), false)
})

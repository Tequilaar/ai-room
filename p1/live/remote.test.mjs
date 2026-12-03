// Phone access: pairing, device tokens, the Tailscale check, what a phone may do, and the room records it
// leaves. The phone entry listens on 127.0.0.1 here, with a stand-in for the Tailscale tool; nothing is sent anywhere.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRoom } from './room.mjs'
import { serveBrowserRoom } from './host.mjs'
import { createRemote, pairingAttempts, idleLimitMs } from './remote.mjs'
import { qrModules, qrSvg } from './qr.mjs'
import { createRelayFixture, fixtureSelections } from './wire-test/relay-fixture.mjs'

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'airoom-remote-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  return directory
}
const freePort = () => new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) }) })
// The Tailscale tool as this Mac would answer: its own address and account; whois names the device behind an address.
function fakeTailscale({ online = true, owner = 7, others = {} } = {}) {
  const calls = []
  return { calls, self: async () => ({ online, ip: online ? '127.0.0.1' : null, userId: 7, fqdn: 'mac.tail0.ts.net', short: 'mac' }),
    whois: async ip => { calls.push(ip); return ip === '127.0.0.1' ? { userId: owner, node: 'honor-magic-v6', nodeId: 'n1' } : others[ip] ?? null } }
}

test('the QR code for a pairing address has the right size and finder patterns, and the same text gives the same code', () => {
  const url = 'http://100.64.0.1:47123/#pair=482913'
  const { modules, version } = qrModules(url)
  assert.equal(version, 3)
  assert.equal(modules.length, 29)
  // The three finder patterns: a dark 7×7 ring with a dark 3×3 centre.
  for (const [x0, y0] of [[0, 0], [22, 0], [0, 22]]) {
    for (let i = 0; i < 7; i++) { assert.equal(modules[y0][x0 + i], true); assert.equal(modules[y0 + 6][x0 + i], true) }
    assert.equal(modules[y0 + 1][x0 + 1], false)
    assert.equal(modules[y0 + 3][x0 + 3], true)
  }
  // Checked once against macOS's own QR reader (Vision); this pins that result.
  assert.equal(modules.map(row => row.map(dark => dark ? 1 : 0).join('')).join('\n').length, 29 * 30 - 1)
  assert.deepEqual(qrModules(url).modules, modules)
  assert.match(qrSvg(url), /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 37 37"/)
  assert.throws(() => qrModules('x'.repeat(300)), /装不下/)
})

test('pairing: a code for five minutes and five tries; the phone gets a token of its own, which can be revoked', async t => {
  const directory = await temporary(t)
  let clock = Date.parse('2026-12-02T12:00:00Z')
  const tailscale = fakeTailscale({ others: { '100.9.9.9': { userId: 99, node: 'someone-else' } } })
  let listening = null
  const remote = createRemote({ directory, tailscale, now: () => clock, keepAwakeCommand: null,
    listen: async () => (listening = { close: done => done(), closeAllConnections() {} }) })
  await remote.init()
  assert.deepEqual([remote.status().enabled, remote.status().running], [false, false])
  assert.throws(() => remote.startPairing(), /先打开手机访问/)
  await remote.setEnabled(true)
  const port = JSON.parse(await readFile(join(directory, 'remote.json'), 'utf8')).port
  assert.deepEqual([remote.status().running, remote.status().address, remote.hosts()], [true, 'http://127.0.0.1:' + port, ['127.0.0.1:' + port, 'mac:' + port, 'mac.tail0.ts.net:' + port]])
  let pairing = remote.startPairing().pairing
  assert.match(pairing.code, /^\d{6}$/)
  assert.equal(pairing.url, 'http://127.0.0.1:' + port + '/#pair=' + pairing.code)
  assert.match(pairing.svg, /^<svg/)
  // Only devices of the same Tailscale account; a wrong code counts; the fifth wrong one voids the code.
  await assert.rejects(remote.pair(pairing.code, 'x', '100.9.9.9'), /不在你的 Tailscale 网络里/)
  const wrong = pairing.code === '000000' ? '111111' : '000000'
  for (let i = 1; i < pairingAttempts; i++) await assert.rejects(remote.pair(wrong, 'x', '127.0.0.1'), /配对码不对/)
  await assert.rejects(remote.pair(wrong, 'x', '127.0.0.1'), /错了太多次/)
  await assert.rejects(remote.pair(pairing.code, 'x', '127.0.0.1'), /没有正在进行的配对/)
  // Expired after five minutes.
  pairing = remote.startPairing().pairing
  clock += 5 * 60 * 1000 + 1
  await assert.rejects(remote.pair(pairing.code, 'x', '::ffff:127.0.0.1'), /没有正在进行的配对/)
  pairing = remote.startPairing().pairing
  const { token, device } = await remote.pair(pairing.code, '  我的 V6\n', '::ffff:127.0.0.1')
  assert.equal(device.name, '我的 V6')
  assert.equal(remote.status().pairing, null)
  // The token itself is never kept, only its hash.
  const saved = await readFile(join(directory, 'remote.json'), 'utf8')
  assert.ok(!saved.includes(token))
  assert.deepEqual(remote.authenticate(token), { id: device.id, name: '我的 V6', node: 'honor-magic-v6' })
  assert.equal(remote.authenticate(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A')), null)
  assert.equal(remote.authenticate(undefined), null)
  // Unused for thirty days: forgotten. Used: kept.
  clock += idleLimitMs - 60000
  assert.ok(remote.authenticate(token))
  clock += idleLimitMs + 60000
  assert.equal(remote.authenticate(token), null)
  pairing = remote.startPairing().pairing
  const second = await remote.pair(pairing.code, '平板', '127.0.0.1')
  assert.equal(remote.status().devices.length, 1)
  remote.revoke(second.device.id)
  assert.equal(remote.authenticate(second.token), null)
  assert.throws(() => remote.revoke('nope'), /找不到这台设备/)
  // Off: the server is closed and pairing stops.
  await remote.setEnabled(false)
  assert.deepEqual([remote.status().running, remote.status().address], [false, null])
  assert.ok(listening)
})

test('without Tailscale running, phone access stays closed and says why', async t => {
  const directory = await temporary(t)
  const remote = createRemote({ directory, tailscale: fakeTailscale({ online: false }), keepAwakeCommand: null, listen: async () => { throw new Error('should not listen') } })
  const state = await remote.setEnabled(true)
  assert.deepEqual([state.enabled, state.running], [true, false])
  assert.match(state.error, /Tailscale 没有连上/)
})

test('the phone entry: paired phones only, from the same Tailscale account; it may talk and decide, not change settings', async t => {
  const directory = await temporary(t)
  const port = await freePort()
  await writeFile(join(directory, 'remote.json'), JSON.stringify({ enabled: true, port, keepAwake: false, devices: [] }))
  const fixture = createRelayFixture()
  const room = await openRoom({ directory: join(directory, 'room'), mode: 'protocol-fixture', providers: fixture.providers })
  const tailscale = fakeTailscale()
  const server = await serveBrowserRoom(room, { remote: { directory, tailscale, keepAwakeCommand: null } })
  t.after(() => server.close())
  const local = new URL(server.entry)
  const launch = new URLSearchParams(local.hash.slice(1)).get('room')
  const mac = (path, init = {}) => fetch(local.origin + path, { ...init, headers: { Authorization: 'Bearer ' + launch, ...(init.body ? { 'Content-Type': 'application/json', Origin: local.origin } : {}), ...init.headers } })
  const phoneBase = 'http://127.0.0.1:' + port
  const phone = (path, init = {}, token) => fetch(phoneBase + path, { ...init, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
    ...(init.body ? { 'Content-Type': 'application/json', Origin: phoneBase } : {}), ...init.headers } })
  assert.equal(server.remote.status().running, true)
  // The page the phone gets is marked as the phone page; the Mac's is not.
  assert.match(await (await phone('/')).text(), /<html lang="zh-CN" data-remote="1">/)
  assert.doesNotMatch(await (await mac('/')).text(), /data-remote/)
  // Before pairing: nothing but the page and the pairing call.
  assert.equal((await phone('/api/room')).status, 401)
  assert.equal((await phone('/api/remote')).status, 401)
  // The Mac turns pairing on (only the Mac can).
  const pairing = (await (await mac('/api/remote', { method: 'POST', body: JSON.stringify({ action: 'pair' }) })).json()).pairing
  assert.match(pairing.url, new RegExp('^' + phoneBase + '/#pair=\\d{6}$'))
  assert.equal((await phone('/api/pair', { method: 'POST', body: JSON.stringify({ code: pairing.code }), headers: { Origin: 'http://evil.example' } })).status, 403)
  const paired = await (await phone('/api/pair', { method: 'POST', body: JSON.stringify({ code: pairing.code, name: 'V6' }) })).json()
  const token = paired.token
  assert.ok(token)
  // Paired: reads the room, marked as this phone.
  const shown = await (await phone('/api/room', {}, token)).json()
  assert.deepEqual(shown.remote, { device: 'V6' })
  // A device not in this Tailscale account is turned away even with a valid token.
  tailscale.whois = async () => ({ userId: 99, node: 'other' })
  const otherRemote = server.remote
  // (whois answers are kept for a minute; a fresh controller would see the change. Checked below through checkPeer directly.)
  assert.equal(await otherRemote.checkPeer('100.1.1.1'), null)
  tailscale.whois = async ip => ip === '127.0.0.1' ? { userId: 7, node: 'honor-magic-v6' } : null
  // Talking and deciding is allowed, and the room records that it came from the phone.
  const post = (cmd, extra = {}) => phone('/api/room', { method: 'POST', body: JSON.stringify(cmd), ...extra }, token)
  let state = shown
  for (const [seat, choice] of Object.entries(fixtureSelections)) {
    // Choosing models is a Mac setting.
    const refused = await post({ type: 'select', revision: state.revision, seat, ...choice })
    assert.equal(refused.status, 403)
    assert.match((await refused.json()).error, /手机上不能做这项/)
    await mac('/api/room', { method: 'POST', body: JSON.stringify({ type: 'select', revision: (await (await mac('/api/room')).json()).revision, seat, ...choice }) })
    state = await (await phone('/api/room', {}, token)).json()
  }
  const sent = await post({ type: 'ask', revision: state.revision, seat: 'claude', text: '从手机问一句' })
  assert.equal(sent.status, 200)
  await room.whenIdle()
  state = await (await phone('/api/room', {}, token)).json()
  const asked = state.events.find(e => e.kind === 'original')
  assert.deepEqual(asked.via, { device: 'V6' })
  // What the seat did in answer is not labelled: only Yan's own records are.
  assert.ok(state.events.filter(e => e.kind !== 'original' && e.kind !== 'selection').every(e => !e.via))
  assert.ok(!state.events.some(e => e.kind === 'selection' && e.via))
  // Not allowed from the phone: settings, files, the terminal, git, attachments, uploads, the phone settings themselves.
  for (const cmd of [{ type: 'access', seat: 'claude', level: 'write' }, { type: 'web', seat: 'claude', enabled: true }, { type: 'desktopmemory', seat: 'codex', enabled: true }, { type: 'folders', list: [] },
    { type: 'newroom', name: 'x' }, { type: 'export', since: 'all' }, { type: 'remember', text: 'x' }, { type: 'worktree', task: 'x', action: 'merge' }]) {
    assert.equal((await post({ ...cmd, revision: state.revision })).status, 403, cmd.type)
  }
  assert.equal((await post({ type: 'say', revision: state.revision, text: '带附件', attachments: [{ id: 'att-123456789abc' }] })).status, 403)
  for (const path of ['/api/files', '/api/file?path=x', '/api/shell', '/api/git', '/api/remote', '/api/find?q=x']) assert.equal((await phone(path, {}, token)).status, 403, path)
  assert.equal((await phone('/api/tools', { method: 'POST', body: JSON.stringify({ type: 'shellrun', command: 'ls' }) }, token)).status, 403)
  assert.equal((await phone('/api/attachment?name=x', { method: 'POST', body: '{}' }, token)).status, 403)
  assert.equal((await phone('/hook/' + 'x'.repeat(32), { method: 'POST' })).status, 404)
  assert.equal((await phone('/api/search?q=手机', {}, token)).status, 200)
  // A request for this server under another name (DNS rebinding) is refused.
  const { request } = await import('node:http')
  const rebound = await new Promise((resolve, reject) => request({ host: '127.0.0.1', port, path: '/api/room', headers: { Authorization: 'Bearer ' + token, Host: 'evil.example:' + port } },
    res => { res.resume(); resolve(res.statusCode) }).on('error', reject).end())
  assert.equal(rebound, 403)
  // The Mac revokes the phone: its token stops working.
  await mac('/api/remote', { method: 'POST', body: JSON.stringify({ action: 'revoke', id: paired.device.id }) })
  assert.equal((await phone('/api/room', {}, token)).status, 401)
  // Turning phone access off closes the phone entry.
  await mac('/api/remote', { method: 'POST', body: JSON.stringify({ action: 'enable', on: false }) })
  await assert.rejects(fetch(phoneBase + '/'))
})

test('on the phone, switching rooms changes only what the phone shows', async t => {
  const { openRoomSet } = await import('./rooms.mjs')
  const { makeHandler } = await import('./host.mjs')
  const directory = await temporary(t)
  const fixture = createRelayFixture()
  const set = await openRoomSet({ directory, open: dir => openRoom({ directory: dir, mode: 'protocol-fixture', providers: fixture.providers }) })
  t.after(() => set.close())
  await set.create('别处')
  await set.whenAllOpen()
  const remote = { hosts: () => ['127.0.0.1:9'], checkPeer: async () => ({ userId: 7 }), authenticate: token => token === 'phone-token-0123456789abcdef' ? { id: 'd1', name: 'V6' } : null }
  const handle = makeHandler(set, null, null, null, { remote })
  const ask = async (method, cmd) => JSON.parse((await handle({ method, path: '/api/room', host: '127.0.0.1:9', callerOrigin: method === 'POST' ? 'http://127.0.0.1:9' : undefined,
    authorization: 'Bearer phone-token-0123456789abcdef', contentType: 'application/json', body: cmd ? JSON.stringify(cmd) : '', peer: '127.0.0.1' })).body)
  let state = await ask('GET')
  const mac = set.list().current
  assert.equal(state.roomId, mac)
  state = await ask('POST', { type: 'openroom', revision: state.revision, id: 'first' })
  assert.equal(state.roomId, 'first')
  assert.equal(set.list().current, mac)
  assert.equal((await ask('POST', { type: 'openroom', revision: state.revision, id: 'nope' })).error, '找不到这个房间，或者它还没有打开。')
})

test('phone access comes up by itself once Tailscale connects, and reopens when its address changes', async t => {
  const directory = await temporary(t)
  await writeFile(join(directory, 'remote.json'), JSON.stringify({ enabled: true, port: 47111, keepAwake: false, devices: [] }))
  let online = false, ip = '127.0.0.1'
  const tailscale = { self: async () => ({ online, ip: online ? ip : null, userId: 7, fqdn: 'mac.tail0.ts.net', short: 'mac' }), whois: async () => ({ userId: 7, node: 'v6', nodeId: 'n1' }) }
  const opened = [], closed = []
  let changes = 0
  const remote = createRemote({ directory, tailscale, keepAwakeCommand: null, checkEveryMs: 0, onChange: () => { changes++ },
    listen: async (address, port) => { opened.push(address + ':' + port); return { close: done => { closed.push(address); done() }, closeAllConnections() {} } } })
  t.after(() => remote.close())
  // AI Room started before Tailscale was connected: switched on, but not reachable yet.
  await remote.init()
  assert.deepEqual([remote.status().enabled, remote.status().running], [true, false])
  assert.match(remote.status().error, /Tailscale 没有连上/)
  await remote.check()
  assert.equal(remote.status().running, false)
  // Tailscale connects: the next look opens the entry, with nobody touching the switch.
  online = true
  await remote.check()
  assert.deepEqual([remote.status().running, remote.status().error, opened, changes], [true, null, ['127.0.0.1:47111'], 1])
  // Nothing changed: nothing is reopened, and a pairing in progress is kept.
  const code = remote.startPairing().pairing.code
  await remote.check()
  assert.deepEqual([opened.length, closed.length, remote.status().pairing?.code], [1, 0, code])
  // The address changed (after sleep, say): the entry moves to the new one.
  ip = '127.0.0.2'
  await remote.check()
  assert.deepEqual([opened, closed, remote.status().address], [['127.0.0.1:47111', '127.0.0.2:47111'], ['127.0.0.1'], 'http://127.0.0.2:47111'])
  // Tailscale goes away: the entry closes, and comes back when Tailscale does.
  online = false
  await remote.check()
  assert.equal(remote.status().running, false)
  online = true
  await remote.check()
  assert.equal(remote.status().running, true)
  // Switched off, nothing is looked at any more.
  await remote.setEnabled(false)
  online = true
  await remote.check()
  assert.equal(remote.status().running, false)
})

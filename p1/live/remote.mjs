// Phone access over the Tailscale network already set up on this Mac. Off until Yan turns it on. When on, the
// room is also served on this Mac's Tailscale address (100.x.x.x) at a fixed port, and nowhere else. A phone
// gets in by pairing: Yan shows a code on the Mac, the phone sends it once and receives a token of its own,
// which Yan can revoke. Every request is also checked to come from a device signed in to the same Tailscale
// account as this Mac. What a phone may do is narrower than on the Mac (see host.mjs).
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { qrSvg } from './qr.mjs'

export const pairingMs = 5 * 60 * 1000
export const pairingAttempts = 5
export const idleLimitMs = 30 * 24 * 60 * 60 * 1000
const error = (message, status = 409) => Object.assign(new Error(message), { status, statusCode: status })
const hash = token => createHash('sha256').update(String(token)).digest()
const plainName = value => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 30)

// The Tailscale command-line tool that comes with the Tailscale app. Only its status and whois are read.
export function tailscaleCli(binary = ['/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'].find(path => existsSync(path)) ?? null) {
  const run = args => new Promise(resolve => {
    if (!binary) return resolve(null)
    execFile(binary, args, { timeout: 8000, maxBuffer: 4 * 1024 * 1024, env: { PATH: '/usr/bin:/bin', HOME: userInfo().homedir } },
      (failure, out) => resolve(failure ? null : out))
  })
  const json = async args => { try { return JSON.parse(await run(args) ?? 'null') } catch { return null } }
  return {
    async self() {
      const status = await json(['status', '--json'])
      if (!status?.Self) return null
      const ip = (status.Self.TailscaleIPs ?? []).find(address => /^100\./.test(address)) ?? null
      const fqdn = String(status.Self.DNSName ?? '').replace(/\.$/, '') || null
      return { online: status.BackendState === 'Running' && Boolean(ip), ip, userId: status.Self.UserID ?? null, fqdn, short: fqdn ? fqdn.split('.')[0] : null }
    },
    async whois(ip) {
      const who = await json(['whois', '--json', ip])
      if (!who?.Node) return null
      return { userId: who.Node.User ?? null, node: String(who.Node.ComputedName ?? who.Node.Name ?? '').replace(/\.$/, ''), nodeId: who.Node.StableID ?? null }
    },
  }
}

export function createRemote({ directory, tailscale = tailscaleCli(), listen, now = () => Date.now(), keepAwakeCommand = ['/usr/bin/caffeinate', '-i', '-w', String(process.pid)],
  bindAddress = null, onChange = () => {}, checkEveryMs = 30000 } = {}) {
  const file = join(directory, 'remote.json')
  let settings = { enabled: false, port: 47100 + randomInt(0, 900), keepAwake: false, devices: [] }
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    settings = { enabled: saved.enabled === true, port: Number.isInteger(saved.port) && saved.port > 1024 && saved.port < 65536 ? saved.port : settings.port,
      keepAwake: saved.keepAwake === true, devices: Array.isArray(saved.devices) ? saved.devices.filter(device => typeof device?.hash === 'string' && typeof device.id === 'string') : [] }
  } catch {}
  const save = () => {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(file + '.tmp', JSON.stringify(settings, null, 1) + '\n', { mode: 0o600 })
    renameSync(file + '.tmp', file)
  }
  let server = null, self = null, failure = null, pairing = null, awake = null, watch = null, checking = false
  const peers = new Map()

  // Devices that have not been used for thirty days are forgotten.
  const prune = () => {
    const before = settings.devices.length
    settings.devices = settings.devices.filter(device => now() - Date.parse(device.lastSeen ?? device.createdAt) <= idleLimitMs)
    if (settings.devices.length !== before) save()
  }
  const hosts = () => !self?.ip ? [] : [self.ip, self.short, self.fqdn].filter(Boolean).map(name => name + ':' + settings.port)
  const address = () => self?.ip ? 'http://' + self.ip + ':' + settings.port : null

  function keepAwake() {
    const want = settings.enabled && settings.keepAwake && Boolean(server) && Array.isArray(keepAwakeCommand)
    if (want && !awake) {
      try { awake = spawn(keepAwakeCommand[0], keepAwakeCommand.slice(1), { stdio: 'ignore' }); awake.on('error', () => { awake = null }); awake.on('exit', () => { awake = null }) } catch { awake = null }
    } else if (!want && awake) { try { awake.kill('SIGTERM') } catch {} awake = null }
  }
  async function start() {
    failure = null
    self = await tailscale.self()
    if (!self?.online) { failure = 'Tailscale 没有连上：先在这台 Mac 上打开 Tailscale 并登录。'; return }
    try { server = await listen(bindAddress ?? self.ip, settings.port) }
    catch (cause) { server = null; failure = cause?.code === 'EADDRINUSE' ? '端口 ' + settings.port + ' 被别的程序占用了。' : '没能在 Tailscale 地址上开启手机访问。' }
  }
  async function stop() {
    pairing = null
    if (server) { const closing = server; server = null; await new Promise(resolve => { closing.close(() => resolve()); closing.closeAllConnections?.() }) }
  }

  // While phone access is on, look now and then whether it is really up: Tailscale may not have been connected
  // when AI Room started, and its address can go away or change while the Mac sleeps. A pairing in progress is
  // only dropped when the entry has to be opened again.
  async function check() {
    if (!settings.enabled || checking) return controller.status()
    checking = true
    try {
      if (!server) { await start(); if (server) { keepAwake(); onChange() } return controller.status() }
      const seen = await tailscale.self()
      if (!seen?.online || seen.ip !== self?.ip) {
        await stop()
        peers.clear()
        await start()
        keepAwake()
        onChange()
      }
      return controller.status()
    } finally { checking = false }
  }
  const watching = () => {
    if (settings.enabled && !watch && checkEveryMs > 0) { watch = setInterval(() => { check().catch(() => {}) }, checkEveryMs); watch.unref?.() }
    if (!settings.enabled && watch) { clearInterval(watch); watch = null }
  }

  const controller = {
    hosts,
    check,
    get running() { return Boolean(server) },
    async init() { prune(); if (settings.enabled) await start(); keepAwake(); watching() },
    status() {
      prune()
      if (pairing && now() > pairing.expiresAt) pairing = null
      return { enabled: settings.enabled, running: Boolean(server), address: server ? address() : null, error: failure,
        tailscale: self ? { online: self.online, name: self.short } : null, keepAwake: settings.keepAwake, keepingAwake: Boolean(awake),
        devices: settings.devices.map(({ id, name, node, createdAt, lastSeen }) => ({ id, name, node: node ?? null, createdAt, lastSeen: lastSeen ?? null })),
        pairing: pairing ? { code: pairing.code, url: pairing.url, svg: pairing.svg, expiresAt: new Date(pairing.expiresAt).toISOString() } : null }
    },
    async setEnabled(on) {
      settings.enabled = on === true
      save()
      if (settings.enabled && !server) await start()
      if (!settings.enabled) { await stop(); failure = null }
      keepAwake()
      watching()
      onChange()
      return controller.status()
    },
    setKeepAwake(on) { settings.keepAwake = on === true; save(); keepAwake(); return controller.status() },
    // A code for one phone, valid for five minutes; the QR code opens the room's address with the code in it.
    startPairing() {
      if (!server) throw error('先打开手机访问。')
      const code = String(randomInt(0, 1000000)).padStart(6, '0')
      const url = address() + '/#pair=' + code
      pairing = { code, url, svg: qrSvg(url), expiresAt: now() + pairingMs, misses: 0 }
      return controller.status()
    },
    cancelPairing() { pairing = null; return controller.status() },
    // The phone's half of pairing. A wrong code counts against the five tries; after that the code is void.
    async pair(code, name, peer) {
      const who = await controller.checkPeer(peer)
      if (!who) throw error('这台设备不在你的 Tailscale 网络里。', 403)
      if (!pairing || now() > pairing.expiresAt) { pairing = null; throw error('没有正在进行的配对，请在 Mac 上点“添加手机”。', 409) }
      const given = Buffer.from(String(code ?? '').trim())
      const wanted = Buffer.from(pairing.code)
      if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
        pairing.misses++
        if (pairing.misses >= pairingAttempts) { pairing = null; throw error('配对码错了太多次，这个配对码已作废。请在 Mac 上重新点“添加手机”。', 403) }
        throw error('配对码不对。', 403)
      }
      pairing = null
      const token = randomBytes(32).toString('base64url')
      const device = { id: 'd-' + randomBytes(5).toString('hex'), name: plainName(name) || '手机', node: who.node || null, nodeId: who.nodeId ?? null,
        hash: hash(token).toString('hex'), createdAt: new Date(now()).toISOString(), lastSeen: new Date(now()).toISOString() }
      settings.devices.push(device)
      save()
      onChange()
      return { token, device: { id: device.id, name: device.name } }
    },
    // The device a token belongs to, if it is still paired and was used in the last thirty days.
    authenticate(token) {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null
      prune()
      const given = hash(token)
      const device = settings.devices.find(item => { const known = Buffer.from(item.hash, 'hex'); return known.length === given.length && timingSafeEqual(known, given) })
      if (!device) return null
      if (now() - Date.parse(device.lastSeen ?? 0) > 10 * 60 * 1000) { device.lastSeen = new Date(now()).toISOString(); save() }
      return { id: device.id, name: device.name, node: device.node }
    },
    revoke(id) {
      const before = settings.devices.length
      settings.devices = settings.devices.filter(device => device.id !== id)
      if (settings.devices.length === before) throw error('找不到这台设备。', 404)
      save()
      onChange()
      return controller.status()
    },
    // The caller must be a device of the same Tailscale account as this Mac. Answers are kept for a minute.
    async checkPeer(peer) {
      const ip = String(peer ?? '').replace(/^::ffff:/, '')
      if (!ip || !self?.userId) return null
      const known = peers.get(ip)
      if (known && now() - known.at < 60000) return known.who
      const who = await tailscale.whois(ip)
      const ok = who && who.userId === self.userId ? who : null
      peers.set(ip, { at: now(), who: ok })
      return ok
    },
    async close() { if (watch) { clearInterval(watch); watch = null } await stop(); settings.enabled && keepAwake(); if (awake) { try { awake.kill('SIGTERM') } catch {} awake = null } },
  }
  return controller
}

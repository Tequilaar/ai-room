import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { openRoom, rolePresets } from './room.mjs'
import { openProfile } from './profile.mjs'
import { openRoomSet } from './rooms.mjs'
import { createNeonSeat } from './providers/neon/seat.mjs'
import * as claude from './providers/claude/index.mjs'
import { createCodexSeat } from './providers/codex/seat.mjs'
import { join } from 'node:path'
import { createActivityWriter, defaultActivityFile } from './activity.mjs'
import { findFiles, listFolder, previewFile, saveFile, within, imageTypes } from './folders.mjs'
import { createRunLog } from './runs.mjs'
import { hookBodyLimit, newSecret } from './triggers.mjs'
import { dirname } from 'node:path'
import { validAttachment, uploadLimit } from './attachments.mjs'
import { createShell, screenshot } from './shell.mjs'
import { createPullRequest, pullRequest, repoInfo } from './git.mjs'
import { extname } from 'node:path'

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/room.js', ['room.js', 'text/javascript; charset=utf-8']],
  ['/room.css', ['room.css', 'text/css; charset=utf-8']],
  ['/markdown.js', ['markdown.js', 'text/javascript; charset=utf-8']],
  ['/desk.js', ['desk.js', 'text/javascript; charset=utf-8']],
  ['/board.js', ['board.js', 'text/javascript; charset=utf-8']],
])
const headers = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  // Pictures fetched with the room's token are shown from blob: URLs; the preview panel frames a local development server.
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; frame-src http://localhost:* http://127.0.0.1:*; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
}
const limit = 64 * 1024
export const stateDirectory = fileURLToPath(new URL('./state/',import.meta.url))
const codex = createCodexSeat()
const neon = createNeonSeat()
export function openLocalRoom(directory = stateDirectory, onChange, profile, onRun) {
  return openRoom({ directory, mode: 'local', providers: {neon, claude, codex}, onChange, profile, onRun })
}
// All rooms kept in a state directory; the window and the terminal open the current one.
// What each seat is doing is mirrored to an activity file other local apps can read (see activity.mjs):
// for the real state folder in ~/Library/Application Support/AI Room/, otherwise beside the rooms.
export async function openLocalRooms(directory = stateDirectory) {
  const file = process.env.AIROOM_ACTIVITY_FILE || (directory === stateDirectory ? defaultActivityFile : join(directory, 'activity.json'))
  const writer = file === 'off' ? null : createActivityWriter(file, { stateDirectory: directory, process: { pid: process.pid, startedAt: new Date().toISOString() } })
  // Finished runs go to runs.jsonl beside the activity file, one line each (see runs.mjs).
  const runs = file === 'off' ? null : createRunLog(join(dirname(file), 'runs.jsonl'))
  let set = null
  const changed = () => { if (set) writer?.write(() => set.snapshot()) }
  // Names, pictures, scenes and model sets are shared by every room in the folder.
  const profile = openProfile(directory, rolePresets)
  set = await openRoomSet({ directory, open: (dir, entry) => openLocalRoom(dir, changed, profile, run => runs?.append(run, { room: entry })) })
  changed()
  // Opening or creating a room changes what the file should show even before anything is recorded there.
  const { create, switchTo, close } = set
  const { snapshot } = set
  // A room in the background changes the file too; and the file says so when AI Room closes.
  return Object.assign(set, {
    close: async () => { try { await close() } finally { writer?.close() } },
    profile, shell: createShell(),
    snapshot: async () => ({ ...(await snapshot()), profile: profile.view() }),
    create: async name => { const result = await create(name); changed(); return result },
    switchTo: async id => { const result = await switchTo(id); changed(); return result },
  })
}
// A single already-open room behaves as a set of one (tests and the protocol-fixture mode).
function asSet(target, profile = null) {
  if (typeof target?.current === 'function') return target
  return { current: () => target, profile, close: () => target.close(), shell: createShell(), search: null, hook: (secret, body) => target.hook?.(secret, body) ?? null,
    snapshot: async () => ({ ...(await target.snapshot()), ...(profile ? { profile: profile.view() } : {}) }),
    create: async () => { throw Object.assign(new Error('这个入口只有一个房间。'), {status:409}) },
    switchTo: async () => { throw Object.assign(new Error('这个入口只有一个房间。'), {status:409}) } }
}
const failure = (status, error) => ({ status, body: JSON.stringify({error}), type: 'application/json' })
function permittedToken(value, token) {
  const given = Buffer.from(value ?? '')
  const expected = Buffer.from('Bearer ' + token)
  return given.length === expected.length && timingSafeEqual(given, expected)
}
const commands = {
  select: ['type','revision','seat','model','effort'], start: ['type','revision','text'],
  ask: ['type','revision','seat','text'], note: ['type','revision','text'], pause: ['type','revision'],
  continue: ['type','revision'], abort: ['type','revision'], credits: ['type','revision','seat','allow'], reset: ['type','revision','seat'],
  auto: ['type','revision','seat','enabled'], catalog: ['type','revision','seat','refresh'],
  access: ['type','revision','seat','level'], workspace: ['type','revision','path'], mentions: ['type','revision','enabled'],
  next: ['type','revision'], unqueue: ['type','revision','id'], newroom: ['type','revision','name'], openroom: ['type','revision','id'],
  roles: ['type','revision','preset','order','parts'], router: ['type','revision','seat','model','effort'], route: ['type','revision','text'], say: ['type','revision','text'],
  name: ['type','revision','seat','name'], scene: ['type','revision','id'], scenesave: ['type','revision','scene'], scenedelete: ['type','revision','id'],
  combosave: ['type','revision','combo'], combodelete: ['type','revision','id'], picturereset: ['type','revision','seat'],
  undo: ['type','revision','ref','force'], approve: ['type','revision','id','allow'], fallback: ['type','revision','enabled'], review: ['type','revision','text'], chair: ['type','revision','seat'], steer: ['type','revision','text'], remember: ['type','revision','text'], forget: ['type','revision','id'], export: ['type','revision','since'],
  folders: ['type','revision','list'], revert: ['type','revision','ref','folder','path','force'], revise: ['type','revision','ref','text'], stopseat: ['type','revision','seat'],
  approveplan: ['type','revision','ref','note'], dropplan: ['type','revision','ref'], context: ['type','revision','lines','chars','summary','seat','model','effort'], summarize: ['type','revision'],
  schedulesave: ['type','revision','schedule'], scheduledelete: ['type','revision','id'], schedulerun: ['type','revision','id'], isolation: ['type','revision','mode'],
  worktree: ['type','revision','task','action'], preview: ['type','revision','command','url'],
  web: ['type','revision','seat','enabled'], autoresume: ['type','revision','enabled'], queuefront: ['type','revision','id'],
  verifymode: ['type','revision','mode'], verify: ['type','revision','task','seat'], fixfrom: ['type','revision','task'],
  triggersave: ['type','revision','trigger'], triggerdelete: ['type','revision','id'], triggerrun: ['type','revision','id'],
  suggest: ['type','revision','seat'], consensus: ['type','revision','text'], consensusact: ['type','revision','ref','action','seat','note'],
}
// Fields a command may carry or leave out: files attached to what Yan sends, and asking for a plan first.
const optional = { consensus: ['attachments'], say: ['attachments','plan'], ask: ['attachments','plan'], start: ['attachments','plan'], note: ['attachments'], review: ['attachments','plan'], route: ['attachments','plan'], revise: ['attachments'] }
const shortText = (value, max) => typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
export function checkCommand(cmd) {
  if (!cmd || Array.isArray(cmd) || !Object.hasOwn(commands, cmd.type) || !Number.isSafeInteger(cmd.revision) || cmd.revision < 0) return false
  const allowed = commands[cmd.type]
  const extras = optional[cmd.type] ?? []
  const keys = Object.keys(cmd).filter(k => !extras.includes(k))
  if (keys.length !== allowed.length || !allowed.every(k=>Object.hasOwn(cmd,k))) return false
  if (Object.hasOwn(cmd,'attachments') && (!Array.isArray(cmd.attachments) || cmd.attachments.length > 10 || !cmd.attachments.every(validAttachment))) return false
  if (Object.hasOwn(cmd,'plan') && typeof cmd.plan !== 'boolean') return false
  if (allowed.includes('seat') && !['neon','claude','codex'].includes(cmd.seat) && !(['chair', 'verify', 'suggest', 'consensusact'].includes(cmd.type) && cmd.seat === '')) return false
  if (cmd.type === 'credits') return typeof cmd.allow === 'boolean'
  if (cmd.type === 'auto' || cmd.type === 'web' || cmd.type === 'autoresume') return typeof cmd.enabled === 'boolean'
  if (cmd.type === 'verifymode') return ['off','auto','strict'].includes(cmd.mode)
  if (cmd.type === 'consensusact') return shortText(cmd.ref, 64) && cmd.ref.length > 0 && ['execute','more','adopt','drop'].includes(cmd.action) && typeof cmd.note === 'string' && cmd.note.length <= 4000
  if (cmd.type === 'verify' || cmd.type === 'fixfrom') return shortText(cmd.task, 64) && cmd.task.length > 0
  if (cmd.type === 'triggersave') return Boolean(cmd.trigger) && typeof cmd.trigger === 'object' && !Array.isArray(cmd.trigger)
  if (['triggerdelete', 'triggerrun'].includes(cmd.type)) return typeof cmd.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(cmd.id)
  if (cmd.type === 'catalog') return typeof cmd.refresh === 'boolean'
  if (cmd.type === 'mentions' || cmd.type === 'fallback') return typeof cmd.enabled === 'boolean'
  if (cmd.type === 'access') return ['text','read','ask','write'].includes(cmd.level)
  if (cmd.type === 'approve') return shortText(cmd.id, 64) && cmd.id.length > 0 && typeof cmd.allow === 'boolean'
  if (cmd.type === 'workspace') return shortText(cmd.path, 1024)
  if (cmd.type === 'name') return typeof cmd.name === 'string' && cmd.name.length <= 20
  if (['scene', 'scenedelete', 'combodelete'].includes(cmd.type)) return typeof cmd.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(cmd.id)
  if (cmd.type === 'scenesave') return Boolean(cmd.scene) && typeof cmd.scene === 'object' && !Array.isArray(cmd.scene)
  if (cmd.type === 'combosave') return Boolean(cmd.combo) && typeof cmd.combo === 'object' && !Array.isArray(cmd.combo)
  if (cmd.type === 'undo') return shortText(cmd.ref, 64) && cmd.ref.length > 0 && typeof cmd.force === 'boolean'
  if (cmd.type === 'remember') return shortText(cmd.text, 300) && cmd.text.trim().length > 0
  if (cmd.type === 'folders') return Array.isArray(cmd.list) && cmd.list.length <= 8 && cmd.list.every(path => shortText(path, 1024) && path.trim().length > 0)
  if (cmd.type === 'revert') return shortText(cmd.ref, 64) && shortText(cmd.folder, 1024) && shortText(cmd.path, 2048) && cmd.path.length > 0 && typeof cmd.force === 'boolean'
  if (['dropplan'].includes(cmd.type)) return shortText(cmd.ref, 64) && cmd.ref.length > 0
  if (cmd.type === 'approveplan') return shortText(cmd.ref, 64) && cmd.ref.length > 0 && typeof cmd.note === 'string' && cmd.note.length <= 4000
  if (cmd.type === 'context') return Number.isInteger(cmd.lines) && Number.isInteger(cmd.chars) && typeof cmd.summary === 'boolean' && [cmd.model, cmd.effort].every(value => shortText(value, 160) && value.trim().length > 0)
  if (cmd.type === 'summarize') return true
  if (cmd.type === 'schedulesave') return Boolean(cmd.schedule) && typeof cmd.schedule === 'object' && !Array.isArray(cmd.schedule)
  if (['scheduledelete', 'schedulerun'].includes(cmd.type)) return typeof cmd.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(cmd.id)
  if (cmd.type === 'isolation') return ['none','worktree'].includes(cmd.mode)
  if (cmd.type === 'worktree') return shortText(cmd.task, 64) && cmd.task.length > 0 && ['merge','discard','keep'].includes(cmd.action)
  if (cmd.type === 'preview') return shortText(cmd.command, 1000) && shortText(cmd.url, 300)
  if (cmd.type === 'export') return ['all','new'].includes(cmd.since)
  if (cmd.type === 'unqueue' || cmd.type === 'openroom' || cmd.type === 'forget' || cmd.type === 'queuefront') return shortText(cmd.id, 64) && cmd.id.length > 0
  if (cmd.type === 'newroom') return shortText(cmd.name, 40) && cmd.name.trim().length > 0
  if (cmd.type === 'roles') return shortText(cmd.preset, 40) && Array.isArray(cmd.order) && cmd.order.length <= 3 &&
    cmd.order.every(seat => ['neon','claude','codex'].includes(seat)) && cmd.parts && typeof cmd.parts === 'object' && !Array.isArray(cmd.parts) &&
    Object.entries(cmd.parts).every(([seat, part]) => ['neon','claude','codex'].includes(seat) && shortText(part, 200))
  if (cmd.type === 'router') return [cmd.model, cmd.effort].every(value => shortText(value, 160) && value.trim().length > 0)
  if (cmd.type === 'select') return [cmd.model,cmd.effort].every(v=>typeof v==='string' && v.trim().length && v.length<=160 && !/[\x00-\x1f\x7f]/.test(v))
  return !allowed.includes('text') || (typeof cmd.text === 'string' && cmd.text.trim().length > 0 && Buffer.byteLength(cmd.text) <= 48 * 1024)
}

// All browser paths go through this boundary. Only the local host selects the providers and storage.
const pictureTypes = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }
const newId = () => 'u-' + randomBytes(5).toString('hex')
export function makeHandler(target, origin, token, profile = null) {
  const rooms = asSet(target, profile)
  const authority = new URL(origin).host
  // Things Yan does from the page that are not room records: the terminal panel, the preview server,
  // a screenshot of the preview for a seat, and opening a pull request.
  async function runTool(tool, room) {
    const folders = room.folders?.() ?? []
    const at = index => { const folder = folders[Number.isInteger(index) ? index : 0]; if (!folder) throw Object.assign(new Error('没有这个文件夹。'), { status:404 }); return folder }
    switch (tool?.type) {
      case 'shellrun': return { id: rooms.shell.run(String(tool.command ?? ''), at(tool.folder)) }
      case 'shellstop': return { stopped: rooms.shell.stop(String(tool.id ?? '')) }
      case 'previewstart': {
        const config = (await room.snapshot()).preview
        if (!config?.command) throw Object.assign(new Error('先在预览设置里填好启动命令。'), { status:400 })
        return { id: rooms.shell.preview(config.command, at(0)) }
      }
      case 'previewstop': { const run = rooms.shell.previewing(); return { stopped: run ? rooms.shell.stop(run.id) : false } }
      case 'screenshot': {
        const png = await screenshot(String(tool.url ?? ''))
        return room.attachments.save('预览截图-' + new Date().toISOString().slice(11, 19).replace(/:/g, '') + '.png', png)
      }
      case 'createpr': {
        if (tool.confirm !== true) throw Object.assign(new Error('创建拉取请求需要确认。'), { status:400 })
        return { url: await createPullRequest(at(0), { draft: tool.draft === true }) }
      }
      default: throw Object.assign(new Error('不支持的操作。'), { status:400 })
    }
  }
  // What the page gets: the room, plus where a local script reaches this run's webhooks (the port changes with
  // every start, so scripts should use trigger.mjs, which looks the address up).
  const shown = async () => ({ ...(await rooms.snapshot()), hooks: { base: origin + '/hook/', script: fileURLToPath(new URL('./trigger.mjs', import.meta.url)) } })
  return async function handle({method, path, host, callerOrigin, authorization, contentType, body='', raw}) {
    if (host !== authority || (callerOrigin != null && callerOrigin !== origin)) return failure(403,'非本房间来源。')
    // A webhook trigger, called by a script on this Mac. The secret in the address is the permission; a web page
    // cannot call it (any Origin header is refused), and nothing but 127.0.0.1 is listened on.
    const hooked = /^\/hook\/([A-Za-z0-9_-]{24,64})$/.exec(path)
    if (hooked) {
      if (method !== 'POST' || callerOrigin != null) return failure(403,'只接受本机脚本的 POST。')
      if (Buffer.byteLength(body) > hookBodyLimit) return failure(413,'事件内容过长（最多 8 KB）。')
      let answer = null
      try { answer = await rooms.hook?.(hooked[1], body) } catch { answer = { ok:false, reason:'房间没有接下这次触发。' } }
      if (!answer) return failure(404,'没有这个触发，或者它被关掉了。')
      return answer.ok ? { status:200, type:'application/json', body:JSON.stringify({ ok:true }) } : failure(409, answer.reason)
    }
    if (method === 'GET' && assets.has(path)) {
      const [file,type]=assets.get(path)
      return {status:200,type,body:await readFile(new URL('./web/'+file,import.meta.url),'utf8')}
    }
    // Seat pictures: the one Yan uploaded, or the default that ships with the page.
    const picture = /^\/avatars\/(neon|claude|codex)(?:\?v=\d{1,16})?$/.exec(path)
    if (method === 'GET' && picture) {
      const found = rooms.profile?.picture(picture[1]) ?? { path: fileURLToPath(new URL('./web/avatars/' + picture[1] + '.webp', import.meta.url)) }
      try { return { status:200, type:pictureTypes[found.path.split('.').pop()] ?? 'application/octet-stream', body:await readFile(found.path) } }
      catch { return failure(404,'没有这个头像。') }
    }
    const upload = /^\/api\/avatar\?seat=(neon|claude|codex)$/.exec(path)
    if (upload) {
      if (!permittedToken(authorization,token)) return failure(401,'请从本次启动给出的房间地址打开。')
      if (method !== 'POST' || callerOrigin !== origin) return failure(403,'只接受来自本房间的上传。')
      if (!rooms.profile) return failure(409,'这个入口不能改头像。')
      try { rooms.profile.setPicture(upload[1], contentType?.split(';')[0].trim(), raw ?? Buffer.from(body)) }
      catch (e) { return failure(e.status ?? 400, e.message) }
      return {status:200,type:'application/json',body:JSON.stringify(await shown())}
    }
    // Everything else under /api/ needs the room's token. Reads of folders, files, diffs and git change nothing.
    const url = new URL(path, origin)
    if (url.pathname !== '/api/room' && url.pathname.startsWith('/api/')) {
      if (!permittedToken(authorization,token)) return failure(401,'请从本次启动给出的房间地址打开。')
      const room = rooms.current()
      const json = value => ({ status:200, type:'application/json', body:JSON.stringify(value) })
      const folderAt = () => {
        const list = room.folders?.() ?? []
        const index = Number(url.searchParams.get('folder') ?? 0)
        if (!Number.isInteger(index) || !list[index]) throw Object.assign(new Error('没有这个文件夹。'), { status:404 })
        return list[index]
      }
      try {
        if (method === 'GET' && url.pathname === '/api/files') return json(listFolder(folderAt(), url.searchParams.get('path') ?? ''))
        if (method === 'GET' && url.pathname === '/api/file') return json(previewFile(folderAt(), url.searchParams.get('path') ?? ''))
        if (method === 'POST' && url.pathname === '/api/file') {
          if (callerOrigin !== origin || contentType?.split(';')[0].trim() !== 'application/json') return failure(403,'只接受来自本房间的 JSON。')
          let edit
          try { edit = JSON.parse(body) } catch { return failure(400,'JSON 无效。') }
          return json(saveFile(folderAt(), url.searchParams.get('path') ?? '', edit?.text, { stamp: typeof edit?.stamp === 'string' ? edit.stamp : null, create: edit?.create === true, force: edit?.force === true }))
        }
        if (method === 'GET' && url.pathname === '/api/raw') {
          const file = within(folderAt(), url.searchParams.get('path') ?? '')
          const type = imageTypes[extname(file).toLowerCase()]
          if (!type) return failure(415,'只能直接显示图片。')
          return { status:200, type, body:await readFile(file) }
        }
        if (method === 'GET' && url.pathname === '/api/find') return json({ files:findFiles(room.folders?.() ?? [], url.searchParams.get('q') ?? '') })
        if (method === 'GET' && url.pathname === '/api/diff') return json(await room.diff(url.searchParams.get('ref') ?? '', url.searchParams.get('folder') ?? '', url.searchParams.get('path') ?? ''))
        if (url.pathname === '/api/attachment') {
          if (method === 'GET') {
            const found = room.attachments?.find(url.searchParams.get('id'))
            if (!found) return failure(404,'没有这个附件。')
            return { status:200, type:found.type, body:await readFile(found.path) }
          }
          if (method !== 'POST' || callerOrigin !== origin) return failure(403,'只接受来自本房间的上传。')
          return json(room.attachments.save(url.searchParams.get('name') ?? 'file', raw ?? Buffer.from(body)))
        }
        if (method === 'GET' && url.pathname === '/api/shell') return json({ runs:rooms.shell.list(), preview:rooms.shell.previewing() })
        if (method === 'GET' && url.pathname === '/api/git') {
          const main = (room.folders?.() ?? [])[0]
          const repo = main ? await repoInfo(main) : null
          let pr = null, prError = null
          if (repo?.github && repo.gh) { try { pr = await pullRequest(main) } catch (e) { prError = e.message } }
          return json({ folder:main ?? null, repo, pr, prError })
        }
        if (method === 'GET' && url.pathname === '/api/search') return json({ results:rooms.search ? await rooms.search(url.searchParams.get('q') ?? '') : [] })
        if (method === 'POST' && url.pathname === '/api/tools') {
          if (callerOrigin !== origin || contentType?.split(';')[0].trim() !== 'application/json') return failure(403,'只接受来自本房间的 JSON。')
          let tool
          try { tool = JSON.parse(body) } catch { return failure(400,'JSON 无效。') }
          return json(await runTool(tool, room))
        }
        return failure(404,'不存在的入口。')
      } catch (e) {
        const code = e.status ?? e.statusCode
        return failure(Number.isInteger(code) && code >= 400 && code <= 599 ? code : 500, e.message || '操作没有完成。')
      }
    }
    if (path !== '/api/room') return failure(404,'不存在的入口。')
    if (!permittedToken(authorization,token)) return failure(401,'请从本次启动给出的房间地址打开。')
    if (!['GET','POST'].includes(method)) return failure(405,'不支持的操作。')
    try {
      if (method === 'GET') return {status:200,type:'application/json',body:JSON.stringify(await shown())}
      if (callerOrigin !== origin || contentType?.split(';')[0].trim() !== 'application/json') return failure(403,'只接受来自本房间的 JSON。')
      if (Buffer.byteLength(body) > limit) return failure(413,'命令过长。')
      let cmd
      try { cmd=JSON.parse(body) } catch { return failure(400,'JSON 无效。') }
      if (!checkCommand(cmd)) return failure(400,'命令字段无效。')
      const shared = ['name', 'scene', 'scenesave', 'scenedelete', 'combosave', 'combodelete', 'picturereset']
      if (shared.includes(cmd.type) && !rooms.profile) return failure(409,'这个入口没有共享的情景和席位设置。')
      if (cmd.type === 'newroom') await rooms.create(cmd.name)
      else if (cmd.type === 'openroom') await rooms.switchTo(cmd.id)
      else if (cmd.type === 'name') rooms.profile.rename(cmd.seat, cmd.name)
      else if (cmd.type === 'picturereset') rooms.profile.resetPicture(cmd.seat)
      else if (cmd.type === 'scenesave') rooms.profile.saveScene({ ...cmd.scene, id: cmd.scene.id || newId() })
      else if (cmd.type === 'scenedelete') rooms.profile.deleteScene(cmd.id)
      else if (cmd.type === 'combosave') rooms.profile.saveCombo({ ...cmd.combo, id: cmd.combo.id || newId() })
      else if (cmd.type === 'combodelete') rooms.profile.deleteCombo(cmd.id)
      else if (cmd.type === 'schedulesave') await rooms.current().dispatch({ ...cmd, schedule: { ...cmd.schedule, id: cmd.schedule.id || newId() } })
      // A new webhook trigger gets its address here; the page never chooses the secret.
      else if (cmd.type === 'triggersave') await rooms.current().dispatch({ ...cmd, trigger: { ...cmd.trigger, id: cmd.trigger.id || newId(),
        ...(cmd.trigger.kind === 'webhook' ? { secret: newSecret() } : { secret: undefined }) } })
      else if (cmd.type === 'scene') {
        // The browser names a scene; the room receives the stored scene itself.
        const scene = rooms.profile.scene(cmd.id)
        if (!scene) return failure(404,'找不到这个情景。')
        await rooms.current().dispatch({ type:'scene', revision:cmd.revision, scene })
      }
      else await rooms.current().dispatch(cmd)
      return {status:200,type:'application/json',body:JSON.stringify(await shown())}
    } catch (e) {
      const code=e.status ?? e.statusCode
      return Number.isInteger(code) && code>=400 && code<=599 ? failure(code,e.message) : failure(500,'本地账本操作未确认。请刷新核对，勿重复提交。')
    }
  }
}

export function serveRoom(directory=stateDirectory) {
  return listenForRoom(() => openLocalRooms(directory))
}

// Tests can supply an already-open isolated room; HTTP clients cannot choose this factory.
export async function serveBrowserRoom(room, { profile = null } = {}) {
  try { return await listenForRoom(() => room, profile) }
  catch (error) { await room.close(); throw error }
}

async function listenForRoom(open, profile = null) {
  const token=randomBytes(32).toString('base64url')
  let handle
  let room
  const server=http.createServer(async(req,res)=>{
    const send=(r)=>{res.writeHead(r.status,{...headers,'Content-Type':r.type});res.end(r.body)}
    if (!handle) return send(failure(503,'房间正在启动。'))
    try {
      let size=0
      const chunks=[]
      const most = req.url?.startsWith('/api/avatar') ? 4 * 1024 * 1024 : req.url?.startsWith('/api/attachment') ? uploadLimit + 1024
        : req.url?.startsWith('/api/file') ? 3 * 1024 * 1024 : limit
      for await (const chunk of req) {
        size+=chunk.length
        if (size>most) return send(failure(413,'内容过大。'))
        chunks.push(chunk)
      }
      const raw=Buffer.concat(chunks)
      send(await handle({method:req.method,path:req.url,host:req.headers.host,callerOrigin:req.headers.origin,
        authorization:req.headers.authorization,contentType:req.headers['content-type'],body:raw.toString('utf8'),raw}))
    } catch { if (!res.headersSent) send(failure(500,'请求中断。请核对记录。')) }
  })
  server.requestTimeout=10000
  server.headersTimeout=8000
  server.keepAliveTimeout=2000
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',()=>{server.removeListener('error',fail);ok()})})
  try {
    room=await open()
    const origin='http://127.0.0.1:'+server.address().port
    handle=makeHandler(room,origin,token,profile)
    return {entry:origin+'/#room='+token, close:async()=>{
      handle=null
      try { room.shell?.close?.() } catch {}
      const closed=new Promise(resolve=>server.close(resolve))
      server.closeAllConnections()
      await Promise.all([closed,room.close()])
    }}
  } catch(e) {server.close();throw e}
}

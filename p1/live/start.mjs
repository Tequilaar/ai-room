import {serveRoom,stateDirectory} from './host.mjs'
import {announce,describeHolders,isAlive,lockHolders,runningRoom} from './running.mjs'
import {spawn} from 'node:child_process'
import {createServiceLog,installGuards} from './log.mjs'
import {buildInfo,logFile,moveLegacyState} from './paths.mjs'

const app = process.argv.includes('--app')

// The service's own log (starts, stops, errors nobody caught; never what was said) and the guards that keep a
// stray failed promise from taking every room down.
const log = createServiceLog(logFile)
let stopService = null
installGuards(log, { stop: () => stopService?.() })
const built = buildInfo()
log.write('starting', 'pid ' + process.pid + (app ? ' app' : '') + ' · ' + (built ? '应用里的代码 ' + (built.commit ?? '') + '（构建于 ' + built.builtAt + '）' : '项目文件夹里的代码'))
// The rooms used to be kept beside the code; they move once to ~/Library/Application Support/AI Room/state.
const moved = moveLegacyState()
if (moved.moved) { log.write('state-moved', moved.moved + ' → ' + stateDirectory); console.log('房间记录已搬到 ' + stateDirectory) }
if (moved.conflict) log.write('state-conflict', '旧位置 ' + moved.conflict + ' 和新位置都有房间记录；用的是新位置，旧的没有动')
if (moved.failed) {
  log.write('state-move-failed', moved.failed + '：' + moved.reason)
  console.error('没能把房间记录从 ' + moved.failed + ' 搬到 ' + stateDirectory + '（' + moved.reason + '）。房间没有打开，旧位置里的东西都还在。')
  process.exit(1)
}

const open = process.argv[2]==='--open'
const show = entry => {
  if (open && process.platform==='darwin') {
    const opener = spawn('/usr/bin/open',[entry],{stdio:'ignore',shell:false})
    opener.on('error',()=>console.error('请在浏览器打开上方本机地址。'))
  }
}
try {
  const server = await serveRoom()
  const withdraw = announce(stateDirectory, server.entry)
  // The app reads the AIROOM_ENTRY line; a person reads the sentence above it.
  console.log('在本机浏览器打开以下地址。关闭此终端会停止房间。\n'+server.entry)
  if (app) console.log('AIROOM_ENTRY '+server.entry)
  show(server.entry)
  let stopping = false
  // Closing the window or the app ends a reply in progress the same way as a pause: recorded, never resent.
  const stop = async()=>{if(stopping)return;stopping=true;try{withdraw();await server.close()}finally{log.write('stopped');process.exit(0)}}
  stopService = async () => { try { withdraw(); await server.close() } catch {} }
  log.write('started', server.entry.replace(/#.*/, ''))
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  process.once('SIGHUP',stop)
  // Started by the app: when the app goes away, its end of this pipe closes and the room stops cleanly.
  if (app) { process.stdin.on('end',stop); process.stdin.on('close',stop); process.stdin.resume() }
} catch(e) {
  // Another entry (the app, the .command or the terminal) already holds the room: open that one instead.
  const running = /已有写入进程/.test(String(e?.message)) ? runningRoom(stateDirectory) : null
  if (running) {
    console.log('房间已经在另一个窗口里运行，打开的是那一个。关闭那个窗口会停止房间。\n'+running.entry)
    if (app) {
      console.log('AIROOM_ENTRY '+running.entry)
      // Stay while the app is open; end when the app quits or the running room stops.
      process.stdin.on('end',()=>process.exit(0)); process.stdin.on('close',()=>process.exit(0)); process.stdin.resume()
      setInterval(()=>{ if (!isAlive(running.pid)) { console.error('原来运行房间的窗口已经关闭。'); process.exit(1) } },3000)
    } else show(running.entry)
  } else {
    log.write('start-failed', e)
    // A ledger held by a process that left no address (a script, a terminal entry, a stuck process): name it.
    const held = /已有写入进程/.test(String(e?.message)) ? describeHolders(lockHolders(stateDirectory)) : null
    console.error(e.code==='STATE_MOVE' ? e.message : e.code==='EPERM' || e.code==='EACCES' ?
      '当前环境禁止监听本机回环地址。本次未启动房间。可使用同目录的 terminal.mjs 打开同一本地账本。' :
      held ?? '无法打开房间。请检查是否已有窗口持有本地账本。')
    process.exitCode=1
  }
}

import { revisionStorage } from '../local-ledger'
import { createRoot } from 'react-dom/client'
import App from './App'
import { createRoomPort } from './room'

const root = createRoot(document.getElementById('root')!)
function notice(title: string, message: string) {
  root.render(<main role="alert" className="notice"><h1>{title}</h1><p>{message}</p>
    <button onClick={() => location.reload()}>重新打开</button></main>)
}

async function start() {
  if (!navigator.locks) {
    notice('无法锁定本地分工记录', '请使用支持 Web Locks 的浏览器，例如新版 Chrome。')
    return
  }
  await navigator.locks.request('ai-room:claude-delegation:offline:v1', { ifAvailable: true }, async lock => {
    if (!lock) {
      notice('分工记录已在另一页打开', '请返回原标签页，或关闭原页后再打开这里。')
      return
    }
    const local = createRoomPort(revisionStorage(window.localStorage))
    let active = true
    const port: typeof local = {
      subscribe: local.subscribe,
      export: local.export,
      dispatch(command) {
        if (!active) return false
        try {
          return local.dispatch(command)
        } catch {
          active = false
          notice('无法安全保存变更', '本页已停止模拟。请重新打开并核对最后一次保存的记录。')
          return false
        }
      },
    }
    root.render(<App port={port} />)
    await new Promise<void>(resolve => window.addEventListener('pagehide', () => {
      active = false
      resolve()
    }, { once: true }))
  })
}
window.addEventListener('pageshow', event => { if (event.persisted) location.reload() })
void start().catch(() => notice('无法打开分工记录', '本机存储不可用，或记录校验失败。请在支持本地存储的浏览器中核对。'))

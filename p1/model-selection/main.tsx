import { revisionStorage } from '../local-ledger'
import { createRoot } from 'react-dom/client'
import App from './App'
import { createRoomPort, type RoomPort } from './room'

const root = createRoot(document.getElementById('root')!)
const lockName = 'ai-room-p1:model-selection:writer:v1'

function showNotice(title: string, detail: string) {
  root.render(
    <main role="alert" style={{ maxWidth: 480, margin: '16vh auto', padding: '0 24px', fontFamily: 'system-ui, sans-serif' }}>
      <h1>{title}</h1>
      <p>{detail}</p>
      <button onClick={() => location.reload()}>重新打开</button>
    </main>
  )
}

function storageFailure() {
  showNotice('本地存储不可用，模拟已停止', '请保留当前浏览器数据，检查浏览器是否允许访问本地存储后再重新打开。')
}

async function openRoom() {
  if (!navigator.locks) {
    showNotice('当前浏览器无法锁定房间', '请用支持 Web Locks 的浏览器打开这份本地预览。')
    return
  }
  await navigator.locks.request(lockName, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
    if (!lock) {
      showNotice('模型选择已在另一页打开', '请回到已打开的标签页，或关闭它后重新打开本页。')
      return
    }

    let active = true
    try {
      const local = createRoomPort(revisionStorage(window.localStorage))
      const port: RoomPort = {
        subscribe: local.subscribe,
        export: local.export,
        dispatch(command) {
          if (!active) return false
          try {
            return local.dispatch(command)
          } catch {
            active = false
            storageFailure()
            return false
          }
        },
      }
      root.render(<App port={port} />)
      await new Promise<void>((release) => window.addEventListener('pagehide', () => {
        active = false
        release()
      }, { once: true }))
    } catch {
      storageFailure()
    }
  })
}

window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload()
})
void openRoom().catch(() => showNotice('无法锁定模拟房间', '请使用新版 Chrome 重新打开本地预览。'))

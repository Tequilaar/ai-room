import { revisionStorage } from '../local-ledger'
import { createRoot } from 'react-dom/client'
import App from './App'
import type { Port } from './contract.ts'
import { createRoomPort } from './engine.ts'

const root = createRoot(document.getElementById('root')!)
function showNotice(title: string, detail: string) {
  root.render(<main role="alert" style={{ maxWidth: 540, margin: '14vh auto', padding: 24, fontFamily: 'system-ui' }}>
    <h1>{title}</h1><p>{detail}</p>
    <button onClick={() => location.reload()}>重新打开</button>
  </main>)
}

async function openRoom() {
  if (!navigator.locks) {
    showNotice('当前浏览器无法锁定房间', '请使用新版 Chrome 打开这个本地文件。')
    return
  }
  await navigator.locks.request('ai-room:relay:offline:v1', { ifAvailable: true }, async lock => {
    if (!lock) {
      showNotice('房间已在另一页打开', '请在原标签页继续，或关闭原标签页后重新打开这里。')
      return
    }
    let active = true
    let timer: number | undefined
    try {
      const local = createRoomPort(revisionStorage(window.localStorage))
      const port: Port = {
        export: local.export,
        subscribe: local.subscribe,
        dispatch(command) {
          if (!active) return false
          try { return local.dispatch(command) } catch {
            active = false
            window.clearTimeout(timer)
            showNotice('模拟已停止', '无法安全保存变更。请保留当前浏览器数据，重新打开后核对最后一次持久记录。')
            return false
          }
        },
      }
      // Schedule only after a committed action in this tab. The saved sequence
      // guards against a callback arriving after pause, review or another task.
      const unsubscribe = port.subscribe(() => {
        window.clearTimeout(timer)
        const { task, events } = port.export()
        if (!active || !task || !['ready', 'dispatched', 'executed'].includes(task.status)) return
        const expectSeq = events.at(-1)?.seq ?? 0
        timer = window.setTimeout(() => port.dispatch({ type: 'tick', taskId: task.id, expectSeq }), 520)
      })
      root.render(<App port={port} />)
      await new Promise<void>(release => window.addEventListener('pagehide', () => {
        active = false
        window.clearTimeout(timer)
        unsubscribe()
        release()
      }, { once: true }))
    } catch {
      showNotice('无法恢复接力记录', '本机存储不可用，或总账校验失败。原数据已保留，所有派发已停止。')
    }
  })
}
window.addEventListener('pageshow', event => { if (event.persisted) location.reload() })
void openRoom().catch(() => showNotice('无法打开接力房间', '请使用新版 Chrome 重新打开本地预览。'))

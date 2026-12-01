import { createRoot } from 'react-dom/client'
import 'virtual:ai-room-utilities.css'
import { createMockRoomPort } from './room/mock'
import type { RoomPort } from './room/contract'
import { App } from './ui/App'

const root = createRoot(document.getElementById('root')!)
const lockName = 'ai-room-p0:local-room-owner:v1'

function showNotice(title: string, message: string, detail?: unknown) {
  root.render(
    <main
      style={{
        maxWidth: 560,
        margin: '14vh auto',
        padding: 28,
        fontFamily: 'system-ui, sans-serif',
        lineHeight: 1.65,
      }}
    >
      <small>AI Room</small>
      <h1>{title}</h1>
      <p>{message}</p>
      {detail instanceof Error && (
        <p>
          <code>{detail.message}</code>
        </p>
      )}
      <button onClick={() => location.reload()}>重新打开房间</button>
    </main>
  )
}

async function openRoom() {
  if (!navigator.locks) {
    showNotice('当前页面无法独占房间', '请使用新版 Chrome 打开此文件，或从项目的本机预览地址进入。')
    return
  }
  // A second tab must never interpret a live writer in the first as a crashed task.
  await navigator.locks.request(lockName, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
    if (!lock) {
      showNotice(
        '房间已在另一个标签页打开',
        '请回到已打开的房间继续操作。关闭原标签页后，可以在这里重新打开。'
      )
      return
    }

    let adapter: ReturnType<typeof createMockRoomPort> | undefined
    const stop = (error: unknown) => {
      adapter?.dispose()
      showNotice(
        '房间已停止运行',
        '无法安全读取或保存本地记录。请保留当前浏览器数据，核对存储状态后再继续。',
        error
      )
    }
    try {
      const active = createMockRoomPort({ storage: window.localStorage, onError: stop })
      adapter = active
      const port: RoomPort = {
        dispatch(command, key) {
          try {
            active.dispatch(command, key)
          } catch (error) {
            stop(error)
          }
        },
        subscribe: (listener) => active.subscribe(listener),
        export: active.export.bind(active),
      }
      root.render(<App port={port} />)
      await new Promise<void>((release) =>
        window.addEventListener(
          'pagehide',
          () => {
            active.dispose()
            release()
          },
          { once: true }
        )
      )
    } catch (error) {
      stop(error)
    }
  })
}

window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload()
})
void openRoom().catch((error) =>
  showNotice(
    '无法获取本地房间',
    '请使用新版 Chrome 直接打开项目内 dist/index.html，或在本机启动 Vite 预览。',
    error
  )
)

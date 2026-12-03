// The room service's own log: when it started and stopped, and errors nobody caught. Never what was said in a
// room. One line per entry in ~/Library/Application Support/AI Room/logs/service.log; past one megabyte the old
// lines move to service.1.log.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

const describe = value => (value instanceof Error ? (value.stack ?? value.message) : typeof value === 'string' ? value : (() => { try { return JSON.stringify(value) } catch { return String(value) } })())
  .replace(/\s*\n\s*/g, ' ⏎ ').slice(0, 4000)

export function createServiceLog(file, { maxBytes = 1024 * 1024, now = () => new Date() } = {}) {
  let ready = false
  return {
    file,
    write(kind, detail = '') {
      try {
        if (!ready) { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); ready = true }
        try { if (statSync(file).size > maxBytes) renameSync(file, file.replace(/\.log$/, '') + '.1.log') } catch {}
        appendFileSync(file, now().toISOString() + ' ' + kind + (detail === '' ? '' : ' ' + describe(detail)) + '\n', { mode: 0o600 })
      } catch {}
    },
  }
}

// A promise nobody waited for that failed must not take the whole service down (Node would end the process):
// it is written to the log and the rooms go on. An error thrown outside any promise leaves the process in an
// unknown state, so that one is logged and the service stops in the usual way, saying where the log is.
export function installGuards(log, { stop = null, target = process, exit = code => process.exit(code), say = text => console.error(text) } = {}) {
  const rejected = reason => log.write('unhandled-rejection', reason)
  let fatal = false
  const thrown = async error => {
    log.write('uncaught-exception', error)
    if (fatal) return
    fatal = true
    say('房间服务遇到没有处理的错误，已停止：' + String(error?.message ?? error).slice(0, 300) + '\n详细记录在 ' + log.file)
    const limit = setTimeout(() => exit(1), 3000)
    limit.unref?.()
    try { await stop?.() } catch {}
    exit(1)
  }
  target.on('unhandledRejection', rejected)
  target.on('uncaughtException', thrown)
  return () => { target.off('unhandledRejection', rejected); target.off('uncaughtException', thrown) }
}

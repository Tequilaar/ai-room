// How long a seat's turn may take. A turn is given up when nothing at all has come from the official client for
// idleMs (a client that is thinking, writing or running a tool keeps sending frames), or after maxMs in all.
// Time spent waiting for Yan to answer an approval card counts for neither: pause() while waiting, resume() after.
export const turnIdleMs = 15 * 60 * 1000
export const turnMaxMs = 2 * 60 * 60 * 1000
const minutes = ms => ms >= 60000 ? Math.round(ms / 60000) + ' 分钟' : Math.round(ms / 1000) + ' 秒'

export function createWatchdog({ idleMs = turnIdleMs, maxMs = turnMaxMs, expire }) {
  let idle = null, total = null, left = maxMs, since = 0, running = false, over = false
  const stop = () => { running = false; clearTimeout(idle); clearTimeout(total) }
  const fire = reason => { if (over) return; stop(); over = true; expire(reason) }
  const watchIdle = () => { clearTimeout(idle); idle = setTimeout(() => fire('等待回复超时（' + minutes(idleMs) + '没有任何动静），远端结果未知'), idleMs) }
  return {
    // Starts, or goes on after a pause; the time already used toward maxMs is kept.
    start() {
      if (over || running) return
      running = true
      since = Date.now()
      watchIdle()
      total = setTimeout(() => fire('这一轮超过了最长时限（' + minutes(maxMs) + '），远端结果未知'), left)
    },
    pause() {
      if (!running) return
      left = Math.max(0, left - (Date.now() - since))
      stop()
    },
    // Something arrived from the client: it is alive.
    touch() { if (running) watchIdle() },
    stop() { stop(); over = true },
  }
}

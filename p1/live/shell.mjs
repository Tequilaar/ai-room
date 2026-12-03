// Commands Yan runs from the room's terminal panel, and the project's development server for the preview
// panel. They run as Yan's own login shell in one of the room's folders, the same as typing them in
// Terminal; nothing here runs a command on its own. Output is kept in memory (the last 200 KB of each run,
// the last 20 runs) and is never sent to a seat unless Yan copies it into a message.
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildInfo } from './paths.mjs'

const keep = 200 * 1024
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g
const error = (message, status = 409) => Object.assign(new Error(message), { status, statusCode: status })

function shellEnvironment() {
  const account = userInfo()
  const { AIROOM_ENTRY, ...rest } = process.env
  return { ...rest, HOME: account.homedir, USER: account.username, LOGNAME: account.username, TERM: 'dumb', NO_COLOR: '1',
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' }
}

export function createShell({ spawnFn = spawn, shell = process.env.SHELL || '/bin/zsh' } = {}) {
  const runs = []
  let serial = 0
  const listeners = new Set()
  const changed = () => { for (const fn of listeners) { try { fn() } catch {} } }

  function start(command, cwd, kind = 'command') {
    if (typeof command !== 'string' || !command.trim() || command.length > 4000) throw error('请输入要运行的命令。', 400)
    const run = { id: 'run-' + (++serial), kind, command: command.trim(), cwd, startedAt: new Date().toISOString(), output: '', exitCode: null, running: true, url: null }
    let child
    try {
      child = spawnFn(shell, ['-l', '-c', run.command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: shellEnvironment() })
    } catch (e) { throw error('无法启动命令：' + e.message) }
    run.child = child
    const add = chunk => {
      run.output = (run.output + String(chunk).replace(ansi, '')).slice(-keep)
      // A development server announces where it listens; the first local address it prints is the preview.
      if (kind === 'preview' && !run.url) run.url = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?[^\s'"<>]*/.exec(run.output)?.[0]?.replace(/[).,;]+$/, '') ?? null
      changed()
    }
    child.stdout?.on('data', add)
    child.stderr?.on('data', add)
    child.on('error', e => { run.output += '\n[无法运行：' + e.message + ']'; run.running = false; changed() })
    child.on('close', (code, signal) => { run.running = false; run.exitCode = code ?? null; run.signal = signal ?? null; run.endedAt = new Date().toISOString(); changed() })
    runs.push(run)
    while (runs.length > 20) {
      const index = runs.findIndex(item => !item.running)
      if (index < 0) break
      runs.splice(index, 1)
    }
    changed()
    return run.id
  }
  // Ends the whole process group: the shell and whatever it started.
  function stop(id) {
    const run = runs.find(item => item.id === id)
    if (!run || !run.running) return false
    const group = run.child?.pid
    try { process.kill(-group, 'SIGTERM') } catch { try { run.child.kill('SIGTERM') } catch {} }
    setTimeout(() => { if (run.running) { try { process.kill(-group, 'SIGKILL') } catch {} } }, 3000).unref?.()
    return true
  }
  const view = run => ({ id: run.id, kind: run.kind, command: run.command, cwd: run.cwd, startedAt: run.startedAt, endedAt: run.endedAt ?? null,
    running: run.running, exitCode: run.exitCode, url: run.url, output: run.output })
  return {
    run: (command, cwd) => start(command, cwd, 'command'),
    // At most one preview server at a time.
    preview(command, cwd) {
      for (const run of runs) if (run.kind === 'preview' && run.running) stop(run.id)
      return start(command, cwd, 'preview')
    },
    stop,
    list: () => runs.map(view),
    previewing: () => { const run = runs.findLast(item => item.kind === 'preview'); return run ? view(run) : null },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    close() { for (const run of runs) stop(run.id) },
  }
}

// A picture of a page, for showing a seat what the preview looks like. Uses the Playwright that the
// project already has for its browser checks; without it, there is no screenshot.
export async function screenshot(url, { width = 1280, height = 800 } = {}) {
  if (!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/.test(url)) throw error('只能截取本机预览地址。', 400)
  let chromium
  try { ({ chromium } = await import('playwright')) } catch {
    // The copy of the code inside the app has no node_modules of its own: use the project's, which it was built from.
    try {
      const source = buildInfo()?.source
      if (!source) throw new Error('no project')
      const found = createRequire(join(source, '..', '..', 'package.json')).resolve('playwright')
      ;({ chromium } = await import(pathToFileURL(found).href))
    } catch { throw error('没有找到 Playwright，不能截图。') }
  }
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width, height } })
    await page.goto(url, { waitUntil: 'networkidle', timeout: 20000 }).catch(() => page.waitForTimeout(1500))
    return await page.screenshot({ type: 'png' })
  } finally { await browser.close() }
}

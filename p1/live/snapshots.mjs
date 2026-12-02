// Snapshots of a room's working folder, taken before and after each turn of a seat that may write
// there, so one turn's changes can be undone. They live in a separate git store beside the room's
// ledger (never in the folder's own .git) and use git's own ignore rules plus a few defaults.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, normalize, sep } from 'node:path'

const defaults = ['.git', 'node_modules/', '.DS_Store', '*.sqlite', '*.sqlite-journal']
const environment = { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }

function git(args, cwd, timeout = 30000, env = environment) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/git', args, { cwd, timeout, maxBuffer: 32 * 1024 * 1024, env },
      (failure, stdout) => failure ? reject(failure) : resolve(stdout))
  })
}
// Each folder keeps its own index in the store, so a room with several folders does not rehash them all every time.
const run = (store, folder, args) => git(['--git-dir=' + store, '--work-tree=' + folder, '-c', 'core.quotepath=false', '-c', 'user.name=AI Room',
  '-c', 'user.email=airoom@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], folder, 30000,
  { ...environment, GIT_INDEX_FILE: store + '/index-' + createHash('sha1').update(folder).digest('hex').slice(0, 12) })

export function createSnapshots(store) {
  async function ready(folder) {
    if (!existsSync(join(store, 'HEAD'))) {
      mkdirSync(store, { recursive: true, mode: 0o700 })
      await git(['init', '-q', '--bare', store], folder)
    }
    mkdirSync(join(store, 'info'), { recursive: true })
    writeFileSync(join(store, 'info', 'exclude'), defaults.join('\n') + '\n')
  }
  // Records the folder as it is now and returns the commit id.
  async function take(folder, label) {
    await ready(folder)
    await run(store, folder, ['add', '-A', '--', '.'])
    await run(store, folder, ['commit', '-q', '--allow-empty', '--no-verify', '-m', label])
    return (await run(store, folder, ['rev-parse', 'HEAD'])).trim()
  }
  // Files that differ between two snapshots: A added, M modified, D deleted.
  async function changes(folder, before, after) {
    const out = await run(store, folder, ['diff', '--name-status', '--no-renames', '-z', before, after])
    const parts = out.split('\0').filter(Boolean)
    const list = []
    for (let i = 0; i + 1 < parts.length; i += 2) list.push({ status: parts[i][0], path: parts[i + 1] })
    return list
  }
  // Of the files a turn changed, those that are no longer as that turn left them.
  async function edited(folder, after, files) {
    const kept = files.filter(file => file.status !== 'D').map(file => file.path)
    const changed = kept.length ? (await run(store, folder, ['diff', '--name-only', '-z', after, '--', ...kept])).split('\0').filter(Boolean) : []
    const recreated = files.filter(file => file.status === 'D' && existsSync(inside(folder, file.path))).map(file => file.path)
    return [...new Set([...changed, ...recreated])]
  }
  // Puts the changed files back as they were before the turn: added ones are removed, the rest restored.
  async function restore(folder, before, files) {
    const back = files.filter(file => file.status !== 'A').map(file => file.path)
    if (back.length) await run(store, folder, ['checkout', before, '--', ...back])
    for (const file of files.filter(item => item.status === 'A')) rmSync(inside(folder, file.path), { force: true })
  }
  // The unified diff of one file between two snapshots (at most 400 KB of it).
  async function diff(folder, before, after, path) {
    inside(folder, path)
    const out = await run(store, folder, ['diff', '--no-color', '--no-ext-diff', '-U3', before, after, '--', path])
    const binary = /^Binary files /m.test(out)
    return { diff: out.length > 400 * 1024 ? out.slice(0, 400 * 1024) + '\n…（改动太长，只显示前 400 KB）' : out, binary }
  }
  return { take, changes, edited, restore, diff }
}

// A path from the store, resolved inside the folder; anything that would leave it is refused.
function inside(folder, path) {
  const full = normalize(join(folder, path))
  if (isAbsolute(path) || !(full + sep).startsWith(normalize(folder) + sep)) throw new Error('path_outside_folder')
  return full
}

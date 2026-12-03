// Snapshots of a room's working folder, taken before and after each turn of a seat that may write
// there, so one turn's changes can be undone. They live in a separate git store beside the room's
// ledger (never in the folder's own .git) and use git's own ignore rules plus a few defaults.
//
// Files over 20 MB are left out (a seat seldom edits those, and copying them would double the folder's size
// and make every turn wait); take() says how many. Each snapshot is a commit of its own, held by a ref of
// its own, so old ones can be dropped: prune() forgets snapshots older than thirty days and lets git free
// the space. Undoing a turn older than that says the snapshot is gone.
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, normalize, sep } from 'node:path'

const defaults = ['.git', 'node_modules/', '.DS_Store', '*.sqlite', '*.sqlite-journal']
export const bigFileBytes = 20 * 1024 * 1024
export const keepSnapshotsMs = 30 * 24 * 60 * 60 * 1000
const addTimeoutMs = 120000
const environment = { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }

function git(args, cwd, timeout = 30000, env = environment) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/git', args, { cwd, timeout, maxBuffer: 32 * 1024 * 1024, env },
      (failure, stdout) => failure ? reject(failure) : resolve(stdout))
  })
}
// Each folder keeps its own index in the store, so a room with several folders does not rehash them all every time.
const keyOf = folder => createHash('sha1').update(folder).digest('hex').slice(0, 12)
const run = (store, folder, args, timeout = 30000) => git(['--git-dir=' + store, '--work-tree=' + folder, '-c', 'core.quotepath=false', '-c', 'user.name=AI Room',
  '-c', 'user.email=airoom@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'core.excludesFile=' + store + '/skip-' + keyOf(folder), ...args], folder, timeout,
  { ...environment, GIT_INDEX_FILE: store + '/index-' + keyOf(folder) })
// A path as a line of a git exclude file: from the folder's top, with the pattern characters taken literally.
const excludeLine = path => '/' + path.replace(/[\\*?\[\]]/g, '\\$&').replace(/ $/, '\\ ')
// Files in the folder larger than the limit (paths from the folder's top). The usual heavy folders are not walked.
function bigFiles(folder, limit) {
  return new Promise(resolve => {
    execFile('/usr/bin/find', ['.', '(', '-name', '.git', '-o', '-name', 'node_modules', ')', '-prune', '-o', '-type', 'f', '-size', '+' + Math.ceil(limit / 1024) + 'k', '-print0'],
      { cwd: folder, timeout: 20000, maxBuffer: 8 * 1024 * 1024, env: environment },
      (failure, stdout) => resolve(String(stdout ?? '').split('\0').filter(Boolean).map(path => path.replace(/^\.\//, '')).filter(path => !path.includes('\n'))))
  })
}

export function createSnapshots(store) {
  async function ready(folder) {
    if (!existsSync(join(store, 'HEAD'))) {
      mkdirSync(store, { recursive: true, mode: 0o700 })
      await git(['init', '-q', '--bare', store], folder)
    }
    mkdirSync(join(store, 'info'), { recursive: true })
    writeFileSync(join(store, 'info', 'exclude'), defaults.join('\n') + '\n')
  }
  // Records the folder as it is now: { id, skipped } with the commit id and how many big files were left out.
  async function takeDetailed(folder, label, { limit = bigFileBytes } = {}) {
    await ready(folder)
    const big = await bigFiles(folder, limit)
    writeFileSync(join(store, 'skip-' + keyOf(folder)), big.map(excludeLine).join('\n') + (big.length ? '\n' : ''))
    const record = async () => {
      await run(store, folder, ['add', '-A', '--', '.'], addTimeoutMs)
      const tree = (await run(store, folder, ['write-tree'])).trim()
      return (await run(store, folder, ['commit-tree', tree, '-m', label])).trim()
    }
    // The folder's index remembers what it has already stored. When the store has dropped some of that since
    // (old snapshots forgotten), the index is thrown away and the folder is read afresh.
    const id = await record().catch(() => { rmSync(join(store, 'index-' + keyOf(folder)), { force: true }); return record() })
    await run(store, folder, ['update-ref', 'refs/airoom/' + Date.now() + '-' + randomBytes(4).toString('hex'), id])
    return { id, skipped: big.length }
  }
  const take = async (folder, label, options) => (await takeDetailed(folder, label, options)).id
  // Forgets snapshots older than maxAgeMs and frees their space. Returns how many were dropped.
  async function prune({ maxAgeMs = keepSnapshotsMs, now = Date.now() } = {}) {
    if (!existsSync(join(store, 'HEAD'))) return 0
    const bare = args => git(['--git-dir=' + store, ...args], store, 120000)
    const refs = (await bare(['for-each-ref', '--format=%(refname) %(creatordate:unix)', 'refs/airoom/', 'refs/heads/'])).split('\n').filter(Boolean)
      .map(line => { const at = line.lastIndexOf(' '); return { ref: line.slice(0, at), at: Number(line.slice(at + 1)) * 1000 } })
    const old = refs.filter(item => Number.isFinite(item.at) && now - item.at > maxAgeMs)
    for (const item of old) await bare(['update-ref', '-d', item.ref])
    if (old.length) {
      // What only the folders' indexes still pointed at goes too, so they start over at the next snapshot.
      for (const name of readdirSync(store)) if (name.startsWith('index-')) rmSync(join(store, name), { force: true })
      await bare(['reflog', 'expire', '--expire=now', '--all'])
      await bare(['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'gc', '-q', '--prune=now'])
    }
    return old.length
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
  // Is this snapshot still kept?
  const known = id => typeof id === 'string' && /^[0-9a-f]{40,64}$/.test(id)
    ? git(['--git-dir=' + store, 'cat-file', '-e', id + '^{commit}'], store).then(() => true, () => false) : Promise.resolve(false)
  return { take, takeDetailed, prune, known, changes, edited, restore, diff }
}

// A path from the store, resolved inside the folder; anything that would leave it is refused.
function inside(folder, path) {
  const full = normalize(join(folder, path))
  if (isAbsolute(path) || !(full + sep).startsWith(normalize(folder) + sep)) throw new Error('path_outside_folder')
  return full
}

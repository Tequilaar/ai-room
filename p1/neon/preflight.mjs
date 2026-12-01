// Offline inventory only. A matching filename is never authorization to execute it.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

const expectedP0 = 'e46428b7fe91d1c5d2537a100c59bcd83a47bfeb80d4c3cf1e35b45b2fb8ed39'
const p0 = await readFile(new URL('../../dist/index.html', import.meta.url))
const actualP0 = createHash('sha256').update(p0).digest('hex')
const knownDirs = [
  ...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute),
  join(homedir(), '.local/bin'),
  join(homedir(), 'bin'),
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/Applications/Antigravity.app/Contents/Resources/bin',
]
const candidates = []
const unreadable = []
for (const dir of new Set(knownDirs)) {
  const entry = join(dir, 'agy')
  try {
    if (!(await stat(entry)).isFile()) continue
    await access(entry, constants.X_OK)
    candidates.push({ entry, realPath: await realpath(entry) })
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') unreadable.push({ entry, code: error.code })
  }
}

console.log(JSON.stringify({
  check: 'offline-inventory-only',
  p0: { matchesAcceptedBuild: actualP0 === expectedP0, sha256: actualP0 },
  agy: { executableCandidates: candidates, unreadable },
  // This inventory never opens login, provider, or billing records and never starts a candidate.
  runtimeProvenance: 'unverified',
  accountAndBilling: 'unverified',
  liveProbe: 'disabled',
}, null, 2))
if (actualP0 !== expectedP0) process.exitCode = 1

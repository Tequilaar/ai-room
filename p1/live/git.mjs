// Git and GitHub for a room's main folder, through the git and gh already installed and signed in on this
// Mac (the same as Yan running them in a terminal). Reading the branch and the pull request changes nothing;
// pushing and creating a pull request happen only when Yan presses the button for it. Task worktrees live
// beside the room's ledger, on branches named airoom/…, and are merged or dropped only when Yan says so.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname } from 'node:path'

const error = (message, status = 409) => Object.assign(new Error(message), { status, statusCode: status })
const ghBinary = () => ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find(path => existsSync(path)) ?? null
const gitBinary = () => ['/usr/bin/git', '/opt/homebrew/bin/git'].find(path => existsSync(path)) ?? 'git'
export function toolEnvironment() {
  const account = userInfo()
  return { HOME: account.homedir, USER: account.username, LOGNAME: account.username, LANG: 'en_US.UTF-8',
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1',
    ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}) }
}
function run(binary, args, cwd, timeout = 60000) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024, env: toolEnvironment() }, (failure, stdout, stderr) => {
      if (failure) reject(Object.assign(failure, { stderr: String(stderr ?? '').trim(), stdout: String(stdout ?? '') }))
      else resolve(String(stdout))
    })
  })
}
export const git = (args, cwd, timeout) => run(gitBinary(), args, cwd, timeout)
const gh = (args, cwd, timeout) => { const bin = ghBinary(); if (!bin) throw error('这台 Mac 上没有找到 GitHub CLI（gh）。'); return run(bin, args, cwd, timeout) }
const firstLine = text => String(text ?? '').split('\n').map(line => line.trim()).find(Boolean) ?? ''

// Branch, changes and upstream of the folder's repository, or null when it is not in one.
export async function repoInfo(folder) {
  let top
  try { top = (await git(['rev-parse', '--show-toplevel'], folder, 10000)).trim() } catch { return null }
  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], folder, 10000).catch(() => '')).trim() || null
  const status = (await git(['status', '--porcelain'], folder, 20000).catch(() => '')).split('\n').filter(Boolean)
  let ahead = null, behind = null, upstream = null
  try {
    upstream = (await git(['rev-parse', '--abbrev-ref', '@{upstream}'], folder, 10000)).trim()
    const [left, right] = (await git(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], folder, 10000)).trim().split(/\s+/).map(Number)
    behind = left; ahead = right
  } catch {}
  const remote = (await git(['remote', 'get-url', 'origin'], folder, 10000).catch(() => '')).trim()
  return { top, branch, changes: status.length, upstream, ahead, behind, github: /github\.com[:/]/.test(remote), gh: Boolean(ghBinary()) }
}

// The pull request of the current branch: state, review and checks, read with gh. Null when there is none.
export async function pullRequest(folder) {
  let raw
  try { raw = await gh(['pr', 'view', '--json', 'number,title,url,state,isDraft,reviewDecision,statusCheckRollup,mergeable,headRefName,baseRefName,headRefOid,comments,reviews'], folder, 30000) }
  catch (e) {
    if (/no pull requests found|could not find/i.test(e.stderr ?? '')) return null
    throw error('读不到拉取请求：' + (firstLine(e.stderr) || e.message))
  }
  const pr = JSON.parse(raw)
  const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : []
  const verdict = check => {
    const value = String(check.conclusion || check.state || check.status || '').toUpperCase()
    return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(value) ? 'pass' : ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(value) ? 'fail' : 'pending'
  }
  const count = { pass: 0, fail: 0, pending: 0 }
  for (const check of checks) count[verdict(check)]++
  return { number: pr.number, title: pr.title, url: pr.url, state: pr.state, draft: pr.isDraft === true, review: pr.reviewDecision || null,
    mergeable: pr.mergeable || null, head: pr.headRefName, base: pr.baseRefName, checks: count,
    failing: checks.filter(check => verdict(check) === 'fail').map(check => String(check.name ?? check.context ?? '检查')).slice(0, 10),
    // For event triggers: the commit the checks ran on, and how much discussion there is (counts only, no text).
    headSha: typeof pr.headRefOid === 'string' ? pr.headRefOid : null,
    comments: Array.isArray(pr.comments) ? pr.comments.length : 0, reviews: Array.isArray(pr.reviews) ? pr.reviews.length : 0 }
}

// Pushes the current branch and opens a pull request with the title and body taken from its commits.
export async function createPullRequest(folder, { draft = false } = {}) {
  const info = await repoInfo(folder)
  if (!info) throw error('主文件夹不在 git 仓库里。')
  if (!info.github) throw error('这个仓库的 origin 不是 GitHub。')
  if (!info.branch || info.branch === 'HEAD') throw error('当前不在任何分支上。')
  const base = (await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], folder, 10000).catch(() => '')).trim().replace(/^origin\//, '')
  if (base && base === info.branch) throw error('当前在默认分支 ' + base + ' 上。先换到一个新分支再建拉取请求。')
  try { await git(['push', '-u', 'origin', 'HEAD'], folder, 120000) }
  catch (e) { throw error('推送没有成功：' + (firstLine(e.stderr) || e.message)) }
  try {
    const out = await gh(['pr', 'create', '--fill', ...(draft ? ['--draft'] : [])], folder, 120000)
    return out.split('\n').map(line => line.trim()).find(line => /^https:\/\//.test(line)) ?? firstLine(out)
  } catch (e) { throw error('创建拉取请求没有成功：' + (firstLine(e.stderr) || e.message)) }
}

// A worktree for one task, on a new branch from the current commit.
export async function addWorktree(folder, path, branch) {
  const info = await repoInfo(folder)
  if (!info) throw error('主文件夹不在 git 仓库里，不能用 worktree 隔离。')
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const base = (await git(['rev-parse', 'HEAD'], folder, 10000)).trim()
  await git(['worktree', 'add', '-q', '-b', branch, path, base], folder, 120000)
  return { base, baseBranch: info.branch, top: info.top }
}
// What the task changed in its worktree (committed or not), as a short stat.
export async function worktreeChanges(path, base) {
  const files = (await git(['status', '--porcelain'], path, 30000)).split('\n').filter(Boolean).length
  const committed = (await git(['rev-list', '--count', base + '..HEAD'], path, 10000).catch(() => '0')).trim()
  return { uncommitted: files, commits: Number(committed) || 0 }
}
async function identity(cwd) {
  const name = (await git(['config', 'user.name'], cwd, 10000).catch(() => '')).trim()
  const email = (await git(['config', 'user.email'], cwd, 10000).catch(() => '')).trim()
  return name && email ? [] : ['-c', 'user.name=AI Room', '-c', 'user.email=airoom@localhost']
}
// Commits whatever the task left uncommitted in its worktree.
export async function commitWorktree(path, message) {
  const left = (await git(['status', '--porcelain'], path, 30000)).split('\n').filter(Boolean)
  if (!left.length) return false
  await git(['add', '-A'], path, 60000)
  await git([...(await identity(path)), 'commit', '-q', '--no-verify', '-m', message], path, 60000)
  return true
}
// Merges the task branch into whatever is checked out in the main folder. A conflict is undone and reported.
export async function mergeBranch(folder, branch) {
  const dirty = (await git(['status', '--porcelain', '--untracked-files=no'], folder, 30000)).split('\n').filter(Boolean)
  if (dirty.length) throw error('主文件夹有还没提交的改动（' + dirty.length + ' 个文件），先提交或收起再合并。')
  try { await git([...(await identity(folder)), 'merge', '--no-ff', '--no-edit', branch], folder, 120000) }
  catch (e) {
    await git(['merge', '--abort'], folder, 30000).catch(() => {})
    throw error('合并有冲突或失败，已还原：' + (firstLine(e.stderr) || firstLine(e.stdout) || e.message))
  }
}
export async function removeWorktree(folder, path, branch, { dropBranch = false } = {}) {
  await git(['worktree', 'remove', '--force', path], folder, 60000).catch(() => {})
  await git(['worktree', 'prune'], folder, 30000).catch(() => {})
  if (dropBranch) await git(['branch', '-D', branch], folder, 30000).catch(() => {})
}

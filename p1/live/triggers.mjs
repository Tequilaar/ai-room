// Event triggers: Yan's own words sent into the room when something happens, instead of at a set time.
// Two sources, both local: the pull request of the room's main folder, read with the gh already signed in on
// this Mac (checks failed or passed, new review or comment, merged), and a webhook on the room's own local
// address that scripts on this Mac can call (a git hook, a build script, a Shortcut). Nothing listens beyond
// 127.0.0.1, and nothing is registered with GitHub.
import { randomBytes } from 'node:crypto'

const seats = ['neon', 'claude', 'codex']
const plain = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max
export const triggerLimit = 20
export const triggerKinds = Object.freeze({ webhook: '本机 webhook', checks_failed: 'PR 检查失败', checks_passed: 'PR 检查全部通过',
  review: 'PR 有新的审查或评论', merged: 'PR 合并了' })
export const targets = Object.freeze({ scene: '按当前情景', chat: '大家同时回', neon: '仅基米氖', claude: '仅 Claude', codex: '仅 Codex' })
export const isGithub = kind => kind !== 'webhook' && Object.hasOwn(triggerKinds, kind)
export const newSecret = () => randomBytes(24).toString('base64url')
export const hookBodyLimit = 8 * 1024

export function normalizeTrigger(item) {
  if (!item || typeof item !== 'object') return null
  const { id, name = '', kind, text, target = 'scene', enabled = true, secret } = item
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(id) || !Object.hasOwn(triggerKinds, kind) || !plain(text, 4000) ||
      !Object.hasOwn(targets, target) || typeof enabled !== 'boolean' || typeof name !== 'string' || name.length > 40) return null
  const base = { id, name: name.trim(), kind, text: text.trim(), target, enabled }
  if (kind !== 'webhook') return base
  // The secret in the address is what lets a local script fire this trigger; it never leaves this Mac.
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{24,64}$/.test(secret)) return null
  return { ...base, secret }
}

// What the pull request looks like for one kind of trigger, as a short mark. The trigger fires when the mark
// changes to a new one; null means "nothing to react to right now".
export function markOf(kind, pr) {
  if (!pr) return null
  const at = pr.headSha ? pr.headSha.slice(0, 12) : 'pr' + pr.number
  if (kind === 'checks_failed') return pr.checks?.fail > 0 ? 'failed:' + at + ':' + [...(pr.failing ?? [])].sort().join(',').slice(0, 200) : null
  if (kind === 'checks_passed') return pr.checks?.pass > 0 && !pr.checks.fail && !pr.checks.pending ? 'passed:' + at : null
  if (kind === 'review') return (pr.reviews ?? 0) + (pr.comments ?? 0) > 0 || pr.review ? 'review:' + pr.number + ':' + (pr.reviews ?? 0) + ':' + (pr.comments ?? 0) + ':' + (pr.review ?? '') : null
  if (kind === 'merged') return pr.state === 'MERGED' ? 'merged:' + pr.number : null
  return null
}
// One line about what happened, added under Yan's words so the seats know why they were woken.
export function describeEvent(kind, pr) {
  const which = '拉取请求 #' + pr.number + '（' + String(pr.title ?? '').slice(0, 80) + '，分支 ' + pr.head + '）'
  if (kind === 'checks_failed') return which + ' 的检查失败了：' + ((pr.failing ?? []).join('、') || pr.checks.fail + ' 项') + '。'
  if (kind === 'checks_passed') return which + ' 的检查全部通过了（' + pr.checks.pass + ' 项）。'
  if (kind === 'review') return which + ' 有新的审查或评论（审查 ' + (pr.reviews ?? 0) + ' 条，评论 ' + (pr.comments ?? 0) + ' 条' + (pr.review ? '，审查结论 ' + pr.review : '') + '）。'
  if (kind === 'merged') return which + ' 已经合并。'
  return which
}
export const isSeat = target => seats.includes(target)

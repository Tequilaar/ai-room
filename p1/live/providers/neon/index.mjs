// Server-only adapter for the reviewed standalone Google CLI. The wire client
// does not start a child. This is the only production entry that can do so.
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { access, lstat, open, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { concreteSelection, runAcpTurn } from './acp.mjs'
import { isolateWorkspace } from './isolation.mjs'

// Provenance and console observation from p1/neon/README.md. Never interpret a
// binary digest or an interactive account label as the effective ACP route.
const RELEASE_DIGEST = 'fcfb9a1f8858539d5614be91dd7466becaeeb7df48ef046c6bfa13594478c905'
const argv = Object.freeze(['acp', '--sandbox', '--disable-telemetry'])
export const launchManifest = Object.freeze({
  executable: '~/.local/bin/agy', argv, transport: 'stdio', protocolVersion: 1,
  reviewedVersion: '1.5.21', reviewedSha256: RELEASE_DIGEST,
})
const binary = () => join(userInfo().homedir, '.local', 'bin', 'agy')
let lastDigest
let lastHandshake
function stamp(stat) {
  return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join('/')
}
async function inspectBinary() {
  const path = binary()
  try {
    const current = await lstat(path, { bigint:true })
    // Inspect only the pinned native file. Never follow a replacement link or
    // hash an unrelated utility/script placed at the reviewed location.
    if (!current.isFile() || current.size !== 231602128n) return 'unrecognised_file'
    await access(path, constants.X_OK)
    const key = stamp(current)
    if (lastDigest?.key === key) return lastDigest.status
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      if (stamp(await handle.stat({bigint:true})) !== key) return 'changed'
      const hash = createHash('sha256')
      for await (const chunk of handle.createReadStream({autoClose:false})) hash.update(chunk)
      if (stamp(await lstat(path,{bigint:true})) !== key) return 'changed'
      const status = hash.digest('hex') === RELEASE_DIGEST ? 'matches_reviewed_digest' : 'different_digest'
      lastDigest = { key,status }
      return status
    } finally { await handle.close() }
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'unverified'
  }
}

export async function inspect({ selection } = {}) {
  const facts = {
    executableStatus: await inspectBinary(),
    launchManifest,
    interactiveUserObservation: 'Google AI Pro · Gemini 4 Neon (High) · Use AI Credits off',
    acpSession: null,
    acpSubscriptionRoute: null,
    acpExtraSpendDisabled: null,
    acpRejectsUnrequestedModelChange: null,
    agentPreapprovedToolsDisabled: null,
    lastHandshake: lastHandshake ? {...lastHandshake} : null,
    startsProcess: false,
  }
  const block = (code, reason) => ({ provider: 'neon', state: 'blocked', code, reason, facts })
  if (!concreteSelection(selection))
    return block('selection_required', '请先为 Neon 明确选择型号和推理档位。')
  if (facts.executableStatus !== 'matches_reviewed_digest')
    return block('cli_unavailable', '未在已核对的位置确认原版 agy 1.5.21 文件指纹。')
  if (lastHandshake) {
    const reason = {
      initialized: lastHandshake.pluginMcpDetected === true
        ? '已连接 agy ACP v1。当前账号的全局插件声明了 MCP，无法仅对本次会话确认关闭。已在创建会话前停下，未发送消息。'
        : '已连接本机原版 agy ACP v1。初始化不返回当前计费渠道、Credits 开关或会话型号；未发送消息。',
      worker_loopback_denied: '已核对原版 agy。原生工作进程无法监听本机回环地址（EPERM），未能核实工作目录的插件排除，未提交会话或消息。',
      exclusion_unverified: '原版 agy 未能确认本次工作目录已排除全局插件，未建立会话或发送消息。',
      user_customizations_unverified: '现有用户的全局 hooks、MCP 或发现清单未能隔离，本次没有建立会话。',
      session_route_unverified: '真实 ACP 会话已核对手选型号和档位；当前会话没有提供可核实的个人订阅渠道，未发送。',
      selection_unavailable: '真实 ACP 会话没有列出这组完整型号与档位，未发送。',
      authentication_required: '原版 ACP 会话没有识别可复用的登录，未发送。',
      local_access_denied: '原版 agy 在 ACP 初始化前报告本机访问被拒绝，未取得会话或发送消息。',
      spawn_denied: '当前运行环境禁止启动已核对的 agy，未发送消息。',
      cli_flags_unsupported: '原版 agy 未接受这组 ACP 启动参数，未发送消息。',
      authentication_unavailable: '原版 agy 在 ACP 初始化时未识别当前登录，未发送消息。',
      timed_out: '原版 agy 在限定时间内未完成 ACP 初始化，未发送消息。',
      cancelled: '本机 ACP 初始化已取消，未发送消息。',
    }[lastHandshake.outcome] ?? '原版 agy 未完成 ACP 初始化（' + lastHandshake.outcome + '），未发送消息。'
    return block('acp_'+lastHandshake.outcome,reason)
  }
  return block('acp_guards_unverified',
    '缺少本次 ACP 会话的套餐内渠道、禁止超额消费、禁止擅自换模及代理端工具限制的可信证据。')
}

// A room poll never reaches this function. Do the effective native discovery
// check first; no live user session is created with unexamined startup hooks.
export async function probe({selection,signal}={}) {
  const before = await inspect({selection})
  if (!concreteSelection(selection) || before.facts.executableStatus !== 'matches_reviewed_digest') return before
  const cwd = await mkdtemp(join(tmpdir(),'airoom-neon-session-'))
  let child
  let started=false
  try {
    const home = userInfo().homedir
    const isolation = await isolateWorkspace({workspace:cwd,home,executable:binary(),signal})
    const facts = {observedAt:new Date().toISOString(),workspaceCheck:isolation.outcome,sessionsCreated:0,modelPrompts:0}
    if (isolation.outcome !== 'workspace_isolated' || signal?.aborted) {
      lastHandshake = {...facts,outcome:signal?.aborted ? 'cancelled' : isolation.outcome}
      return inspect({selection})
    }
    child=spawn(binary(),[...argv,'--process-per-session','--log-file','/dev/null'],{
      cwd,env:{HOME:home,PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'},shell:false,stdio:['pipe','pipe','pipe'],
    })
    await once(child,'spawn')
    started=true
    let loopbackDenied=false
    child.stderr.on('data',chunk=>{if (/listen tcp 127\.0\.0\.1:\d+: bind: (operation not permitted|permission denied)/i.test(chunk.toString())) loopbackDenied=true})
    const result = await runAcpTurn({readable:child.stdout,writable:child.stdin,cwd,selection,signal,timeoutMs:15000,
      // ACP session config can attest the choice. Neither config_options nor the
      // list of offered auth methods identifies the selected personal billing path.
      // No speculative field or historic screenshot can issue a send capability.
      beforePrompt:() => null,
    })
    lastHandshake = {...facts,initialized:result.initialized===true,sessionsCreated:result.sessionId ? 1 : 0,
      selection:result.sessionSelection ? {model:result.sessionSelection.model,effort:result.sessionSelection.effort} : null,
      modelPrompts:result.promptSubmitted ? 1 : 0,
      outcome:loopbackDenied ? 'worker_loopback_denied' : result.reason==='no_dispatch_permission' ? 'session_route_unverified' : result.reason}
    return inspect({selection})
  } finally {
    try { if (started) await endChild(child) }
    finally {await rm(cwd,{recursive:true,force:true})}
  }
}

async function endChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const ended = once(child, 'close')
  const timer = setTimeout(() => child.kill('SIGKILL'), 500)
  try {
    child.kill('SIGTERM')
    await ended
  } finally { clearTimeout(timer) }
}

// Legacy direct callers get visibility only. Only a room-owned, bound operation
// would be entitled to send a prompt; it cannot be enabled through this API.
export async function dispatch({selection}={}) {
  return inspect({selection})
}

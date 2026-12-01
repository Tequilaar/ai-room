// A real SDK initialization handshake. This module has no model-input writer.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, lstat, mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'

const version = '2.1.317'
const digest = '09f153b46b5df9e8b3454716d682a91901de020cbca630f61dec1a015b32b5e9'
const maxBytes = 1024 * 1024
const blocked = (code, reason, facts = {}) => ({provider:'claude',state:'blocked',code,reason,facts})

// Return only public enumerations/booleans. Native AccountInfo can also include email/org.
export function summarizeInitialization(data, selection) {
  const catalogue = Array.isArray(data?.models) ? data.models : null
  const entry = catalogue?.find(item => (item?.resolvedModel ?? item?.value) === selection.model)
  const account = data?.account
  return {
    initializationReply:true, versionMatches:data?.claude_code_version === version,
    maxPlan:typeof account?.subscriptionType === 'string' ? /^(?:Claude )?Max(?: (?:5|20)[x×])?$/i.test(account.subscriptionType) : null,
    firstParty:typeof account?.apiProvider === 'string' ? account.apiProvider === 'firstParty' : null,
    reportedTokenSource:['claude.ai','none','api_key_helper','oauth_token'].includes(account?.tokenSource) ? account.tokenSource : null,
    reportsApiKey:typeof account?.apiKeySource === 'string' ? account.apiKeySource !== 'none' : null,
    fastMode:['on','off','cooldown'].includes(data?.fast_mode_state) ? data.fast_mode_state : null,
    modelListed:catalogue ? Boolean(entry) : null,
    effortListed:Array.isArray(entry?.supportedEffortLevels) ? entry.supportedEffortLevels.includes(selection.effort) : null,
    activeEffort:null, creditsOff:null, subscriptionOnlyRoute:null, modelInputs:0,
  }
}

async function verifyInstallation(path, account) {
  if ((await lstat(path)).size !== 312806400) throw new Error('binary')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const hash = createHash('sha256')
    for await (const bytes of file.createReadStream({autoClose:false})) hash.update(bytes)
    if (hash.digest('hex') !== digest) throw new Error('binary')
  } finally { await file.close() }
  const base = '/Library/Application Support/ClaudeCode'
  const prefs = '/Library/Managed Preferences'
  for (const item of [join(base,'managed-settings.json'),join(base,'managed-settings.d'),join(base,'managed-mcp.json'),
    join(prefs,'com.anthropic.claudecode.plist'),join(prefs,account.username,'com.anthropic.claudecode.plist'),
    join(account.homedir,'.claude','remote-settings.json')]) {
    try { await lstat(item) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
    throw new Error('managed_policy')
  }
}

function initialize(child, id, selection, signal) {
  return new Promise(resolve => {
    let buffer = '', totalBytes = 0
    const timer = setTimeout(() => finish('init_timeout'), 12000)
    const aborted = () => finish('probe_cancelled')
    const finish = (code, facts) => {
      clearTimeout(timer)
      child.stdout.off('data',onData)
      signal?.removeEventListener('abort',aborted)
      resolve({code,facts})
    }
    function onData(chunk) {
      totalBytes += Buffer.byteLength(chunk)
      if (totalBytes > maxBytes) return finish('native_output_limit')
      buffer += chunk
      let delimiter
      while ((delimiter = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0,delimiter).trim()
        buffer = buffer.slice(delimiter+1)
        if (!line) continue
        let frame
        try { frame=JSON.parse(line) } catch { return finish('invalid_native_frame') }
        if (frame?.type === 'system') continue
        if (frame?.type !== 'control_response' || frame.response?.request_id !== id ||
            frame.response?.subtype !== 'success') return finish('unexpected_native_response')
        return finish('initialized',summarizeInitialization(frame.response.response,selection))
      }
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',onData)
    child.once('error',() => finish('native_launch_failed'))
    child.once('close',code => finish('native_process_ended',{cliExitCode:code}))
    child.stdin.on('error',() => finish('native_pipe_closed'))
    if (signal?.aborted) return aborted()
    signal?.addEventListener('abort',aborted,{once:true})
    child.stdin.write(JSON.stringify({type:'control_request',request_id:id,request:{subtype:'initialize'}})+'\n')
  })
}

// Called only for an explicitly addressed seat. Viewing the room never starts a CLI.
export async function probe({selection,signal} = {}) {
  if (selection?.model !== 'claude-sonnet-5-5' || selection?.effort !== 'high') {
    return blocked('claude_selection_unverified','当前只核过个人 Max 的 Sonnet 5.5 / High，保留你的选择。')
  }
  if (process.platform !== 'darwin' || signal?.aborted) return blocked('probe_unavailable','当前无法启动对应的 Mac 本机检查。')
  const account = userInfo()
  const path = join(account.homedir,'.local','share','claude','versions',version)
  let work, child, exited
  try {
    await verifyInstallation(path,account)
    signal?.throwIfAborted()
    work = await mkdtemp(join(tmpdir(),'airoom-claude-init-'))
    const settings = {disableAllHooks:true,fastMode:false,fallbackModel:[],switchModelsOnFlag:false}
    child = spawn(path,['--print','--verbose','--input-format','stream-json','--output-format','stream-json',
      '--safe-mode','--setting-sources','','--settings',JSON.stringify(settings),'--tools','','--strict-mcp-config',
      '--mcp-config','{"mcpServers":{}}','--permission-mode','dontAsk','--no-session-persistence',
      '--model',selection.model,'--effort',selection.effort], {cwd:work,shell:false,stdio:['pipe','pipe','ignore'],env:{
        HOME:account.homedir,USER:account.username,LOGNAME:account.username,PATH:'/usr/bin:/bin',TMPDIR:work,LANG:'C',
        ANTHROPIC_CONFIG_DIR:work,
        DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_NON_ESSENTIAL_MODEL_CALLS:'1',CLAUDE_CODE_DISABLE_CRON:'1',
    }})
    exited = new Promise(resolve => child.once('close',resolve))
    const {code,facts} = await initialize(child,randomUUID(),selection,signal)
    if (code !== 'initialized') return blocked(code,'房间未收到原版 Claude Code 的初始化回执，已在模型输入前停止。',{modelInputs:0,...facts})
    const reason = facts.maxPlan === true
      ? '原版进程已报告 Max；初始化回执无法确认本轮仅走订阅、实际档位及额外 credits 状态，已停止。'
      : '原版 Claude Code 已回应房间；这个发送进程的初始化回执未确认个人 Max，已停止。'
    return blocked('claude_native_init_without_send',reason,facts)
  } catch (error) {
    return blocked('claude_probe_precondition',error.message === 'managed_policy' ? '存在未核对的受管策略，未启动 Claude。' : '未能安全核对原版 Claude Code 及启动条件；没有提交模型消息。',{modelInputs:0})
  } finally {
    if (child) {
      child.stdin.destroy()
      const fallback = setTimeout(() => child.kill('SIGKILL'),500)
      child.kill('SIGTERM')
      try { await exited } finally { clearTimeout(fallback) }
    }
    if (work) await rmdir(work).catch(() => {})
  }
}

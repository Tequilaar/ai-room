import {execFile, spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat, mkdtemp, open, realpath, rm} from 'node:fs/promises'
import {tmpdir, userInfo} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'
import evidence from '../../../providers/evidence/codex-local.json' with { type: 'json' }

const binary = evidence.path_observation.executed_mach_o
const run = promisify(execFile)
const cleanPath = '/usr/bin:/bin'

async function checkBinary(signal) {
  const facts = {digestMatches:false, nativeStrictVerificationExit:null}
  if (process.platform !== 'darwin' || await realpath(binary) !== binary) return facts
  const file = await open(binary, constants.O_RDONLY | constants.O_NOFOLLOW)
  let original
  try {
    original = await file.stat({bigint:true})
    if (!original.isFile()) return facts
    const hash = createHash('sha256')
    for await (const chunk of file.createReadStream({autoClose:false})) {
      signal?.throwIfAborted()
      hash.update(chunk)
    }
    facts.digestMatches = hash.digest('hex') === evidence.integrity.mach_o_sha256
  } finally { await file.close() }
  if (!facts.digestMatches) return facts
  try {
    await run('/usr/bin/codesign',['--verify','--strict',binary],{
      env:{PATH:cleanPath}, signal, timeout:8000, maxBuffer:8192,
    })
    facts.nativeStrictVerificationExit = 0
  } catch (error) {
    facts.nativeStrictVerificationExit = Number.isInteger(error.code) ? error.code : null
  }
  const current = await lstat(binary,{bigint:true})
  if (['ino','dev','size','mtimeNs','ctimeNs'].some(key => current[key] !== original[key])) facts.digestMatches = false
  return facts
}

// Only the installed native client resolves its own existing sign-in. No env-based
// credentials, files, shell, login, thread or inference input are passed by this host.
export async function probeNative(base, signal, readStatus) {
  const facts = {...base.facts, nativeStrictVerificationExit:null, digestMatches:null,
    observedAt:new Date().toISOString(), nativeProcessStarted:false}
  const stop = (code,reason) => ({...base, state:'blocked', code, reason, facts})
  let directory, child, exited, escalation, deadline
  const cancel = () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGTERM')
    escalation ??= setTimeout(() => child.kill('SIGKILL'),300)
  }
  try {
    signal?.throwIfAborted()
    Object.assign(facts,await checkBinary(signal))
    signal?.throwIfAborted()
    if (!facts.digestMatches || facts.nativeStrictVerificationExit !== 0) {
      return stop('codex_native_unverified', facts.digestMatches
        ? '原版 Codex 指纹匹配，当前 macOS 进程的严格验签未通过，未启动账户连接。'
        : '未在已核对的原版 Codex 路径匹配固定指纹，未启动账户连接。')
    }
    signal?.throwIfAborted()
    directory = await mkdtemp(join(tmpdir(),'airoom-codex-status-'))
    signal?.throwIfAborted()
    child = spawn(binary,[
      '-c','model_provider="openai"','-c','chatgpt_base_url="https://chatgpt.com/backend-api/"',
      '-c','check_for_update_on_startup=false','-c','analytics.enabled=false',
      '-c','otel.exporter="none"','-c','otel.trace_exporter="none"',
      '-c','features.plugins=false','-c','features.hooks=false','-c','mcp_servers={}',
      '-c','log_dir='+JSON.stringify(directory),'-c','sqlite_home='+JSON.stringify(directory),
      'app-server','--listen','stdio://',
    ], {cwd:directory,env:{HOME:userInfo().homedir, PATH:cleanPath, TMPDIR:directory,
      CODEX_SQLITE_HOME:directory, LANG:'en_US.UTF-8'},stdio:['pipe','pipe','ignore'],shell:false})
    exited = new Promise(resolve => child.once('close',resolve))
    signal?.addEventListener('abort',cancel,{once:true})
    await new Promise((resolve,reject) => {child.once('spawn',resolve); child.once('error',reject)})
    facts.nativeProcessStarted = true
    if (signal?.aborted) {cancel(); signal.throwIfAborted()}
    deadline = setTimeout(cancel,18000)
    const report = await readStatus(child.stdout,child.stdin)
    signal?.throwIfAborted()
    return {...report, facts:{...report.facts, digestMatches:facts.digestMatches,
      nativeStrictVerificationExit:0, nativeProcessStarted:true, observedAt:facts.observedAt}}
  } catch {
    return stop(signal?.aborted ? 'probe_cancelled' : 'codex_status_unavailable',
      signal?.aborted ? '已中止本机 Codex 检查。' : '本机 Codex 连接检查未完成，未发送消息。')
  } finally {
    clearTimeout(deadline)
    signal?.removeEventListener('abort',cancel)
    cancel()
    if (exited) await exited
    clearTimeout(escalation)
    if (directory) await rm(directory,{force:true,recursive:true})
  }
}

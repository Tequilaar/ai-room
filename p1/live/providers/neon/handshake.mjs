import { spawn } from 'node:child_process'

// This client owns only the ACP initialize exchange. In particular it has no
// method for creating an agent session or submitting message text.
export function initializeAcp({ executable, args, cwd, env, signal }) {
  const request = {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: 1, clientInfo: { name: 'AI Room', version: '1' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
  }
  if (signal?.aborted) return Promise.resolve({ outcome:'cancelled', initializeWritten:false })
  return new Promise(resolve => {
    const child = spawn(executable,args,{cwd,env,shell:false,stdio:['pipe','pipe','pipe']})
    let bytes = Buffer.alloc(0)
    let diagnostic = ''
    let initializeWritten = false
    let final = null
    let killTimer
    const abort = () => stop('cancelled')
    const timeout = setTimeout(() => stop('timed_out'),7000)
    function stop(outcome, fields={}) {
      if (final) return
      final = {outcome,...fields}
      child.stdin.end()
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        killTimer = setTimeout(() => child.kill('SIGKILL'),300)
      }
    }
    child.once('spawn',() => {
      if (signal?.aborted) return abort()
      initializeWritten = child.stdin.write(JSON.stringify(request)+'\n') || child.stdin.writableLength > 0
    })
    child.once('error', error => stop(error.code === 'EACCES' || error.code === 'EPERM' ? 'spawn_denied' : 'spawn_failed'))
    child.stdin.on('error',() => { /* An early CLI exit is accounted for on close. */ })
    child.stderr.on('data', chunk => {
      // Keep at most a small diagnostic window in memory. Report only known classes.
      if (diagnostic.length < 4096) diagnostic += chunk.subarray(0,4096-diagnostic.length).toString('utf8')
    })
    child.stdout.on('data', chunk => {
      if (final) return
      if (bytes.length + chunk.length > 256*1024) return stop('invalid_frame')
      bytes = Buffer.concat([bytes,chunk])
      const end = bytes.indexOf(10)
      if (end < 0) return
      let frame
      try { frame = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,end))) }
      catch { return stop('invalid_frame') }
      if (frame?.jsonrpc !== '2.0' || frame.id !== 1 || Object.hasOwn(frame,'method') ||
          Object.hasOwn(frame,'result') === Object.hasOwn(frame,'error')) return stop('unexpected_frame')
      if (frame.error) return stop('initialize_rejected',{rpcCode:Number.isSafeInteger(frame.error.code) ? frame.error.code : null})
      const result = frame.result
      if (result?.protocolVersion !== 1 || !result.agentCapabilities || typeof result.agentCapabilities !== 'object')
        return stop('incompatible_protocol')
      const personalOffered = Array.isArray(result.authMethods) && result.authMethods.some(method => method?.id === 'oauth-personal')
      stop('initialized',{protocolVersion:1,personalMethodAdvertised:personalOffered})
    })
    child.once('close',(code, signalName) => {
      clearTimeout(timeout)
      clearTimeout(killTimer)
      signal?.removeEventListener('abort',abort)
      let outcome = 'cli_exited_before_initialize'
      if (/operation not permitted|permission denied|read-only file system/i.test(diagnostic)) outcome='local_access_denied'
      else if (/unknown flag|flag provided but not defined|unknown option/i.test(diagnostic)) outcome='cli_flags_unsupported'
      else if (/authentication required|not signed in/i.test(diagnostic)) outcome='authentication_unavailable'
      resolve({...(final ?? {outcome,exitCode:code,terminatedBySignal:Boolean(signalName)}),initializeWritten})
    })
    signal?.addEventListener('abort',abort,{once:true})
    if (signal?.aborted) abort()
  })
}

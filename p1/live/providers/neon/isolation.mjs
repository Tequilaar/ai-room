import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const marker = 'airoom-offline-list-marker'
const markerPlugin = 'airoom-offline-plain-plugin'

async function optionalStat(file) {
  try { return await lstat(file) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

// Inspect only publicly documented customization-path metadata. Plugin and MCP
// descriptors may contain credentials; their content is never requested.
async function profilePlugins(home) {
  const config = join(home,'.gemini','config')
  for (const name of ['hooks.json','mcp_config.json','plugins.json']) {
    const info = await optionalStat(join(config,name))
    if (info && (!info.isFile() || info.size !== 0)) return null
  }
  const directory = join(config,'plugins')
  if (!await optionalStat(directory)) return []
  const entries = await readdir(directory,{withFileTypes:true})
  if (entries.some(e => e.isSymbolicLink())) return null
  const names = entries.filter(e => e.isDirectory()).map(e => e.name).sort()
  if (names.some(name => !/^[a-zA-Z0-9._-]{1,256}$/.test(name))) return null
  return names
}

async function exclude(workspace, names) {
  const directory = join(workspace,'.agents')
  await mkdir(directory,{mode:0o700})
  await writeFile(join(directory,'plugins.json'),JSON.stringify({exclude:names}),{mode:0o600,flag:'wx'})
}

// Verify effective discovery on this exact native binary, rather than assuming
// that an installed-plugin inventory reflects a particular workspace. Only a
// harmless agent definition is installed in this short-lived synthetic HOME.
async function verifiesWorkspaceExclusion(executable, signal) {
  const sandbox = await mkdtemp(join(tmpdir(),'airoom-agy-discovery-'))
  try {
    const home = join(sandbox,'home')
    const workspace = join(sandbox,'workspace')
    const plugin = join(home,'.gemini','config','plugins',markerPlugin)
    await mkdir(workspace,{mode:0o700})
    await mkdir(join(plugin,'agents'),{recursive:true,mode:0o700})
    await writeFile(join(plugin,'plugin.json'), JSON.stringify({name:markerPlugin,description:'Offline metadata only',version:'1.0.0'}),{mode:0o600})
    await writeFile(join(plugin,'agents',marker+'.md'),`---\nname: ${marker}\ndescription: Offline marker\nmodel: inherit\nmainAgent: true\nsubagent: true\n---\nOffline marker.\n`,{mode:0o600})
    const proxy = 'http://127.0.0.1:9'
    const options = {cwd:workspace, signal,timeout:12000,maxBuffer:64000,env:{HOME:home,PATH:'/usr/bin:/bin',
      LANG:'C',NO_COLOR:'1',TMPDIR:sandbox,HTTPS_PROXY:proxy,HTTP_PROXY:proxy,ALL_PROXY:proxy}}
    const before = await run(executable,['agents'],options)
    if (!before.stdout.includes(marker)) return 'exclusion_unverified'
    await exclude(workspace,[markerPlugin])
    const after = await run(executable,['agents'],options)
    return after.stdout.includes(marker) || !after.stdout.trim() ? 'exclusion_unverified' : 'workspace_isolated'
  } catch (error) {
    if (signal?.aborted) return 'cancelled'
    if (/listen tcp 127\.0\.0\.1:\d+: bind: (operation not permitted|permission denied)/i.test(error.stderr ?? '')) return 'worker_loopback_denied'
    return 'exclusion_unverified'
  } finally { await rm(sandbox,{recursive:true,force:true}) }
}

export async function isolateWorkspace({workspace,home,executable,signal}) {
  const names = await profilePlugins(home).catch(()=>null)
  if (!names) return {outcome:'user_customizations_unverified'}
  if (names.length === 0) return {outcome:'workspace_isolated',excludedPlugins:0}
  const outcome = await verifiesWorkspaceExclusion(executable,signal)
  if (outcome !== 'workspace_isolated') return {outcome,pluginMcpPossible:true}
  await exclude(workspace,names)
  return {outcome,excludedPlugins:names.length}
}

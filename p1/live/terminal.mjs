// Alternate room entry for a terminal where loopback listeners are unavailable.
// The same local providers and persisted state are shared with the browser entry.
import {createInterface} from 'node:readline'
import {resolve} from 'node:path'
import {checkCommand,openLocalRooms,stateDirectory} from './host.mjs'

const options=process.argv.slice(2)
const stdio=options[0]==='--jsonl'
const args=stdio ? options.slice(1) : options
if(args.length && !(args.length===2 && args[0]==='--directory' && args[1])) {
  console.error('用法：node terminal.mjs [--jsonl] [--directory 本地账本目录]')
  process.exit(2)
}
const directory=args.length ? resolve(args[1]) : stateDirectory
const rooms=await openLocalRooms(directory)
const levels={文字:'text',读:'read',问:'ask',写:'write'}
const print=value=>console.log(JSON.stringify(value))
function show(state) {
  const here=state.rooms?.list.find(item=>item.id===state.rooms.current)
  console.log('\nAI Room · '+(here?.name ?? '本机房间')+' · 记录版本 '+state.revision+' · 工作文件夹 '+state.workspaceInUse+(state.mentions?' · 允许互相点名':''))
  for(const [seat,report] of Object.entries(state.providers)){
    const c=state.selections[seat]
    console.log(seat, c ? c.model+' / '+c.effort : '未选择', '额度用完后'+(state.credits?.[seat] ? '可用' : '不用')+' credits', state.sessions?.[seat]?.continues ? '接续上一轮会话' : '新会话', state.auto?.[seat] ? '主动参与群聊' : '仅被点名时发言',
      state.quotas?.[seat]?.quota ?? '', {text:'只回文字',read:'可读文件',write:'可读写文件'}[state.access?.[seat] ?? 'text'], report.state,report.reason)
  }
  if(state.scene)console.log('当前情景', (state.scene.key?state.scene.key.toUpperCase()+' · ':'')+state.scene.name, '（'+state.scene.mode+'）')
  if(state.roles)console.log('接力分工', state.roles.order.map(seat=>seat+'（'+state.roles.parts[seat].split('：')[0]+'）').join(' → '), '· 自动分派用', state.router.seat, state.router.model+' / '+state.router.effort)
  if(state.routing)console.log('正在自动分派…')
  if(state.approvals?.length)console.log('等你批准：'+state.approvals.map((a,i)=>(i+1)+'. '+a.seat+' '+a.summary).join('  ')+'（输入 允许 1 或 拒绝 1）')
  if(state.task)console.log('当前任务',state.task.state,state.task.seat,state.task.reason||'')
  if(state.queue?.length)console.log('排队',state.queue.map((q,i)=>(i+1)+'. '+(q.request.type==='ask'?'@'+q.request.seat:q.request.type==='round'?'讨论':q.request.type==='review'?'评审':'接力')+' '+q.request.text.slice(0,30)).join('  '))
  console.log('输入：状态｜记录｜选择 <neon|claude|codex> <型号> <档位>｜额度 <neon|claude|codex> <开|关>｜新会话 <neon|claude|codex>｜主动 <neon|claude|codex> <开|关>｜型号 <neon|claude|codex>｜权限 <neon|claude|codex> <文字|读|问|写>｜文件夹 <路径或 默认>｜互相点名 <开|关>｜转交 <开|关>｜取消排队 <序号>｜下一条｜房间｜新房间 <名字>｜切换 <序号>｜发言 <原文>｜@neon/@claude/@codex <单席任务原文>｜<直接输入：按当前情景发出>｜情景［ 序号］｜改名 <席位> <名字>｜任务 <接力原文>｜分派 <原文，由小模型判断交给谁>｜评审 <问题>｜主席 <席位|默认>｜分工 [预设]｜记住 <一句话>｜记忆｜忘记 <序号>｜导出［ 新］｜撤销 <记录序号>（撤销! 强制）｜允许/拒绝 <序号>｜补充 <回复途中补充的话>｜分派模型 <neon|claude|codex> <型号> <档位>｜暂停｜继续｜中止｜退出')
}
let state=await rooms.snapshot()
if(!stdio)show(state)
const input=createInterface({input:process.stdin,crlfDelay:Infinity})
try {
  for await (const line of input) {
    try {
      let cmd
      if(stdio) {
        cmd=JSON.parse(line)
      } else {
        if(line==='退出')break
        if(line==='记录'){console.log((await rooms.snapshot()).events.map(e=>'#'+e.seq+' '+e.kind+' '+e.text).join('\n'));continue}
        if(line==='房间'){console.log(state.rooms.list.map((r,i)=>(r.id===state.rooms.current?'* ':'  ')+(i+1)+'. '+r.name).join('\n'));continue}
        if(line==='状态')cmd={type:'snapshot'}
        else if(line==='继续')cmd={type:'continue',revision:state.revision}
        else if(line==='暂停')cmd={type:'pause',revision:state.revision}
        else if(line.startsWith('发言 '))cmd={type:'note',revision:state.revision,text:line.slice(3)}
        else if(line==='中止')cmd={type:'abort',revision:state.revision}
        else if(line.startsWith('任务 '))cmd={type:'start',revision:state.revision,text:line.slice(3)}
        else if(line==='情景'){console.log(rooms.profile.view().scenes.map(sc=>(state.scene?.id===sc.id?'* ':'  ')+(sc.key?sc.key.toUpperCase():'·')+'  '+sc.name+'  ('+sc.mode+')').join('\n'));continue}
        else if(line.startsWith('情景 ')){const word=line.slice(3).trim(); const sc=rooms.profile.sceneByKey(word.toLowerCase())??rooms.profile.view().scenes.find(x=>x.name===word); if(sc)cmd={type:'scene',revision:state.revision,id:sc.id}}
        else if(/^改名 (neon|claude|codex)( \S+)?$/.test(line)){const [,seat,name='']=line.split(' ');cmd={type:'name',revision:state.revision,seat,name}}
        else if(line.startsWith('评审 '))cmd={type:'review',revision:state.revision,text:line.slice(3)}
        else if(/^主席 (neon|claude|codex|默认)$/.test(line))cmd={type:'chair',revision:state.revision,seat:line.slice(3)==='默认'?'':line.slice(3)}
        else if(line.startsWith('分派 '))cmd={type:'route',revision:state.revision,text:line.slice(3)}
        else if(/^(允许|拒绝) \d+$/.test(line)){const item=state.approvals?.[Number(line.slice(3))-1]; if(item)cmd={type:'approve',revision:state.revision,id:item.id,allow:line.startsWith('允许')}}
        else if(line.startsWith('补充 '))cmd={type:'steer',revision:state.revision,text:line.slice(3)}
        else if(line.startsWith('记住 '))cmd={type:'remember',revision:state.revision,text:line.slice(3).trim()}
        else if(line==='记忆'){console.log(state.memory.length ? state.memory.map((m,i)=>(i+1)+'. '+m.note+'（'+m.by+'）').join('\n') : '还没有记忆。');continue}
        else if(line.startsWith('忘记 ')){const item=state.memory?.[Number(line.slice(3).trim())-1]; if(item)cmd={type:'forget',revision:state.revision,id:item.id}}
        else if(/^撤销!? #?\d+$/.test(line)){const seq=Number(line.replace(/\D/g,'')); const e=(await rooms.snapshot()).events.find(x=>x.seq===seq); if(e)cmd={type:'undo',revision:state.revision,ref:e.event_id,force:line.startsWith('撤销!')}}
        else if(line==='导出'||line==='导出 新'){cmd={type:'export',revision:state.revision,since:line==='导出'?'all':'new'}}
        else if(line==='分工'){
          console.log(Object.entries(state.presets).map(([id,preset])=>(id===state.roles.preset?'* ':'  ')+id+'  '+preset.label).join('\n'))
          continue
        } else if(line.startsWith('分工 ')){
          const preset=state.presets?.[line.slice(3).trim()]
          if(preset)cmd={type:'roles',revision:state.revision,preset:line.slice(3).trim(),order:preset.order,parts:preset.parts}
        } else if(line.startsWith('分派模型 ')){
          const parts=line.trim().split(/\s+/)
          if(parts.length===4)cmd={type:'router',revision:state.revision,seat:parts[1],model:parts[2],effort:parts[3]}
        }
        else if(line.startsWith('@')){
          const target=/^@(neon|claude|codex) ([\s\S]+)$/i.exec(line)
          if(target)cmd={type:'ask',seat:target[1].toLowerCase(),text:target[2],revision:state.revision}
        } else if(line.startsWith('权限 ')){
          const parts=line.trim().split(/\s+/)
          if(parts.length===3 && levels[parts[2]])cmd={type:'access',revision:state.revision,seat:parts[1],level:levels[parts[2]]}
        } else if(line.startsWith('文件夹 ')){
          const path=line.slice(4).trim()
          cmd={type:'workspace',revision:state.revision,path:path==='默认'?'':path}
        } else if(line.startsWith('互相点名 ')){
          const value=line.slice(5).trim()
          if(['开','关'].includes(value))cmd={type:'mentions',revision:state.revision,enabled:value==='开'}
        } else if(line.startsWith('转交 ')){
          const value=line.slice(3).trim()
          if(['开','关'].includes(value))cmd={type:'fallback',revision:state.revision,enabled:value==='开'}
        } else if(line==='下一条'){
          cmd={type:'next',revision:state.revision}
        } else if(line.startsWith('取消排队 ')){
          const entry=state.queue?.[Number(line.slice(5).trim())-1]
          if(entry)cmd={type:'unqueue',revision:state.revision,id:entry.id}
        } else if(line.startsWith('新房间 ')){
          cmd={type:'newroom',revision:state.revision,name:line.slice(4).trim()}
        } else if(line.startsWith('切换 ')){
          const entry=state.rooms.list[Number(line.slice(3).trim())-1]
          if(entry)cmd={type:'openroom',revision:state.revision,id:entry.id}
        } else if(line.startsWith('主动 ')){
          const parts=line.trim().split(/\s+/)
          if(parts.length===3 && ['开','关'].includes(parts[2]))cmd={type:'auto',revision:state.revision,seat:parts[1],enabled:parts[2]==='开'}
        } else if(line.startsWith('型号 ')){
          const parts=line.trim().split(/\s+/)
          if(parts.length===2){
            const listed=(await rooms.current().dispatch({type:'catalog',seat:parts[1],refresh:true,revision:state.revision})).catalogs?.[parts[1]]
            console.log(listed?.items ? listed.items.map(item=>item.model+'  '+item.efforts.join('/')+(item.label!==item.model?'  '+item.label:'')).join('\n') : (listed?.error ?? '没有读到型号目录。'))
            continue
          }
        } else if(line.startsWith('新会话 ')){
          const parts=line.trim().split(/\s+/)
          if(parts.length===2)cmd={type:'reset',revision:state.revision,seat:parts[1]}
        } else if(line.startsWith('额度 ')){
          const parts=line.trim().split(/\s+/)
          if(parts.length===3 && ['开','关'].includes(parts[2]))cmd={type:'credits',revision:state.revision,seat:parts[1],allow:parts[2]==='开'}
        } else if(line.startsWith('选择 ')){
          const parts=line.trim().split(/\s+/)
          if(parts.length===4)cmd={type:'select',revision:state.revision,seat:parts[1],model:parts[2],effort:parts[3]}
        }
      }
      // Anything that is not a command is said in the room, answered the way the current scene says.
      if(!stdio && !cmd && line.trim() && !/^(选择|额度|新会话|主动|型号|权限|文件夹|互相点名|取消排队|新房间|切换|转交|撤销|允许|拒绝|主席|分工|分派模型) /.test(line))cmd={type:'say',revision:state.revision,text:line}
      if(cmd?.type==='scene' && checkCommand(cmd)){const scene=rooms.profile.scene(cmd.id); await rooms.current().dispatch({type:'scene',revision:cmd.revision,scene}); state=await rooms.snapshot(); if(stdio)print(state); else show(state); continue}
      if(cmd?.type==='name' && checkCommand(cmd)){rooms.profile.rename(cmd.seat,cmd.name); state=await rooms.snapshot(); if(stdio)print(state); else show(state); continue}
      if(cmd?.type==='snapshot' && Object.keys(cmd).length===1)state=await rooms.snapshot()
      else if(checkCommand(cmd)){
        if(cmd.type==='newroom')await rooms.create(cmd.name)
        else if(cmd.type==='openroom')await rooms.switchTo(cmd.id)
        else await rooms.current().dispatch(cmd)
        if(stdio)await rooms.current().whenIdle()
        state=await rooms.snapshot()
      } else throw new Error('输入不符合房间命令格式。')
      if(stdio)print(state)
      else { show(state); if(cmd?.type==='export')console.log(state.events.at(-1).text) }
    } catch(e) { if(stdio)print({error:e.message});else console.error(e.message) }
  }
} finally { await rooms.close() }

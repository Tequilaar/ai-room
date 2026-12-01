// Alternate room entry for a terminal where loopback listeners are unavailable.
// The same local providers and persisted state are shared with the browser entry.
import {createInterface} from 'node:readline'
import {resolve} from 'node:path'
import {checkCommand,openLocalRoom,stateDirectory} from './host.mjs'

const options=process.argv.slice(2)
const stdio=options[0]==='--jsonl'
const args=stdio ? options.slice(1) : options
if(args.length && !(args.length===2 && args[0]==='--directory' && args[1])) {
  console.error('用法：node terminal.mjs [--jsonl] [--directory 本地账本目录]')
  process.exit(2)
}
const directory=args.length ? resolve(args[1]) : stateDirectory
const room=await openLocalRoom(directory)
const print=value=>console.log(JSON.stringify(value))
function show(state) {
  console.log('\nAI Room · 本机房间 · 记录版本 '+state.revision)
  for(const [seat,report] of Object.entries(state.providers)){
    const c=state.selections[seat]
    console.log(seat, c ? c.model+' / '+c.effort : '未选择', '额度用完后'+(state.credits?.[seat] ? '可用' : '不用')+' credits', state.sessions?.[seat]?.continues ? '接续上一轮会话' : '新会话', state.auto?.[seat] ? '主动参与群聊' : '仅被点名时发言',
      state.quotas?.[seat]?.quota ?? '', report.state,report.reason)
  }
  if(state.task)console.log('当前任务',state.task.state,state.task.seat,state.task.reason||'')
  console.log('输入：状态｜记录｜选择 <neon|claude|codex> <型号> <档位>｜额度 <neon|claude|codex> <开|关>｜新会话 <neon|claude|codex>｜主动 <neon|claude|codex> <开|关>｜型号 <neon|claude|codex>｜发言 <原文>｜@neon/@claude/@codex <单席任务原文>｜任务 <三席接力原文>｜暂停｜继续｜中止｜退出')
}
let state=await room.snapshot()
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
        if(line==='记录'){console.log((await room.snapshot()).events.map(e=>'#'+e.seq+' '+e.kind+' '+e.text).join('\n'));continue}
        if(line==='状态')cmd={type:'snapshot'}
        else if(line==='继续')cmd={type:'continue',revision:state.revision}
        else if(line==='暂停')cmd={type:'pause',revision:state.revision}
        else if(line.startsWith('发言 '))cmd={type:'note',revision:state.revision,text:line.slice(3)}
        else if(line==='中止')cmd={type:'abort',revision:state.revision}
        else if(line.startsWith('任务 '))cmd={type:'start',revision:state.revision,text:line.slice(3)}
        else if(line.startsWith('@')){
          const target=/^@(neon|claude|codex) ([\s\S]+)$/i.exec(line)
          if(target)cmd={type:'ask',seat:target[1].toLowerCase(),text:target[2],revision:state.revision}
        } else if(line.startsWith('主动 ')){
          const parts=line.trim().split(/\s+/)
          if(parts.length===3 && ['开','关'].includes(parts[2]))cmd={type:'auto',revision:state.revision,seat:parts[1],enabled:parts[2]==='开'}
        } else if(line.startsWith('型号 ')){
          const parts=line.trim().split(/\s+/)
          if(parts.length===2){
            const listed=(await room.dispatch({type:'catalog',seat:parts[1],refresh:true,revision:state.revision})).catalogs?.[parts[1]]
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
      if(cmd?.type==='snapshot' && Object.keys(cmd).length===1)state=await room.snapshot()
      else if(checkCommand(cmd)){
        await room.dispatch(cmd)
        if(stdio)await room.whenIdle()
        state=await room.snapshot()
      } else throw new Error('输入不符合房间命令格式。')
      if(stdio)print(state)
      else show(state)
    } catch(e) { if(stdio)print({error:e.message});else console.error(e.message) }
  }
} finally { await room.close() }

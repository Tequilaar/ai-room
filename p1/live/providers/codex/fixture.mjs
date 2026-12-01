// Memory-only stdio peer. It has no process launcher, network client or login.
import { createCodexMemoryLink } from './index.mjs'

export function createCodexFixture({mode='success',journal=new Map(), reply='fixture-codex-accepted',
                                    timeoutMs=1500, delayMs=0} = {}) {
  const {client:session, toClient, toPeer} = createCodexMemoryLink({journal,timeoutMs})
  const trace=[]
  let sequence=0
  let threadId
  const send = frame => { if (!toClient.destroyed) toClient.write(JSON.stringify(frame)+'\n') }
  const done = (id,result) => send({id,result})
  const finalItem = () => ({type:'agentMessage', id:'answer', phase:'final_answer',text:reply})
  const finalTurn = id => ({id, status:'completed', error:null, items:[finalItem()]})
  const notify = (method,params) => send({method,params})
  function handle(message) {
    trace.push(message)
    const {id,method,params}=message
    switch (method) {
      case 'initialize': done(id,{userAgent:'in-memory-codex-peer'}); return
      case 'initialized': return
      case 'account/read':
        done(id,{account:{type:'chatgpt',planType:'pro',email:'synthetic@example.invalid'},userId:'synthetic-private-marker'})
        return
      case 'account/rateLimits/read':
        done(id,{rateLimits:{limitId:'codex',ordinaryUsageAllowed:true,spendControlReached:false,
          credits:{hasCredits:true,balance:'fixture-private-balance'}}})
        return
      case 'model/list':
        done(id,{data:[{model:'fixture-model',supportedReasoningEfforts:[{reasoningEffort:'high'}]}],nextCursor:null})
        return
      case 'thread/start':
        threadId='fixture-thread-'+(++sequence)
        done(id,{thread:{id:threadId},model:params.model,
          reasoningEffort:mode==='lower_effort' ? 'fixture-lower' : params.config.model_reasoning_effort})
        return
      case 'turn/start': {
        const turnId = 'turn-'+params.clientUserMessageId
        const base={threadId:params.threadId,turnId}
        const ack = () => done(id,{turn:{id:turnId,status:'inProgress',items:[],error:null}})
        if (mode==='unknown_submit') { toClient.end(); return }
        if (mode!=='early_receipts') ack()
        const notifications = () => {
          if (mode==='disconnect') { toClient.end(); return }
          if (mode==='rerouted') notify('model/rerouted',{...base,fromModel:params.model,toModel:'fixture-other',reason:'highRiskCyberActivity'})
          if (mode==='retry') notify('error',{...base,willRetry:true,error:{message:'fictional retry'}})
          if (mode==='quota') notify('error',{...base,willRetry:false,error:{codexErrorInfo:'usageLimitExceeded',message:'fixture'}})
          notify('item/completed',{...base,turnId:'wrong-turn',item:{...finalItem(),text:'wrong receipt'}})
          notify('item/completed',{...base,item:finalItem()})
          if (mode==='duplicate') notify('item/completed',{...base,item:finalItem()})
          if (mode==='conflict') notify('item/completed',{...base,item:{...finalItem(),text:'mismatch'}})
          notify('turn/completed',{threadId:base.threadId,turn:finalTurn(turnId)})
          if (mode==='duplicate') notify('turn/completed',{threadId:base.threadId,turn:finalTurn(turnId)})
          if (mode==='early_receipts') ack()
        }
        setTimeout(notifications,delayMs)
        return
      }
      case 'thread/read': {
        const record = [...journal.values()].find(record => record.threadId===params.threadId && record.turnId)
        done(id,{thread:{id:params.threadId,turns:record ? [finalTurn(record.turnId)] : []}})
        return
      }
    }
  }
  let pending=''
  toPeer.setEncoding('utf8')
  toPeer.on('data', chunk => {
    pending+=chunk
    let i
    while ((i=pending.indexOf('\n'))!==-1) {
      const row=pending.slice(0,i)
      pending=pending.slice(i+1)
      if (row) queueMicrotask(() => handle(JSON.parse(row)))
    }
  })
  const close=() => { session.close(); toClient.destroy(); toPeer.destroy() }
  return {session,trace,close}
}

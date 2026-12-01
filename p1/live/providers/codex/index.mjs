import { createHash, randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { probeNative } from './native.mjs'
import evidence from '../../../providers/evidence/codex-local.json' with { type: 'json' }

const explicitValue = value => typeof value === 'string' &&
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value) && !/^(?:auto|default|latest)$/i.test(value)
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 512 &&
  !/[\s\x00-\x1f\x7f]/u.test(value)
const selected = selection => explicitValue(selection?.model) && explicitValue(selection?.effort)
const blocked = (code, reason) => ({ provider: 'codex', state: 'blocked', code, reason })

function snapshot({ selection } = {}) {
  const local = evidence.path_observation
  const facts = {
    cliVersion: local.cli_version, evidenceSource: '2026-12-01 local offline schema',
    nativeStrictVerificationExit: evidence.integrity.native_codesign_verify_strict_exit,
    subscriptionObserved: false, creditsObserved: false, sessionBindingObserved: false,
    perTurnZeroCreditLimit: evidence.schema.binding.per_turn_provider_exact_route_or_no_credit_spend_condition_discovered,
    requestedSelection: selected(selection) ? { model: selection.model, effort: selection.effort } : null,
  }
  const status = selected(selection)
    ? blocked('subscription_guard_unverified', '尚未核实本次 Codex 连接。原生协议未提供按轮禁用付费 credits 的设置。')
    : blocked('selection_required', '请先为 Codex 显式选择具体型号和推理档位。')
  return { ...status, facts }
}

let observation = null
export const probeWithoutSelection = true
export async function inspect({selection} = {}) {
  if (!observation) return snapshot({selection})
  const report = structuredClone(observation)
  report.facts.requestedSelection = selected(selection) ? {model:selection.model, effort:selection.effort} : null
  const entry = report.facts.catalog?.find(item => item.model === selection?.model)
  report.facts.selectedModelInCatalog = entry ? true : report.facts.catalogComplete && selection ? false : null
  report.facts.selectedEffortInCatalog = entry && selection ? entry.efforts.includes(selection.effort) : null
  return report
}

// Explicit local action only. Snapshot polling cannot spawn a provider.
export async function probe({selection, signal} = {}) {
  const base = snapshot({selection})
  const result = await probeNative(base, signal, async (readable,writable) => {
    const connection = attachCodex({readable,writable,timeoutMs:5000})
    try { return await connection.readSessionStatus({selection}) }
    finally { connection.close() }
  })
  if (!signal?.aborted) observation = structuredClone(result)
  return result
}

// app-server uses newline-delimited JSON-RPC on stdio, without the jsonrpc member.
class Wire {
  #rpc = new Map()
  #decoder = new StringDecoder('utf8')
  #buffer = ''
  #serial = 0
  closed = false

  constructor(readable, writable, timeout, notification, disconnected) {
    this.input = readable
    this.output = writable
    this.timeout = timeout
    this.disconnect = () => {
      if (this.closed) return
      this.closed = true
      for (const call of this.#rpc.values()) call.reject(new Error('codex_transport_closed'))
      this.#rpc.clear()
      disconnected()
    }
    const receive = message => {
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('invalid_frame')
      if (typeof message.method === 'string') {
        if (Object.hasOwn(message, 'id')) {
          // No application approval, tool execution, token refresh or other server-initiated action.
          this.write({ id: message.id, error: { code: -32601, message: 'Client action is disabled' } })
          notification('client/requestRefused', message.params ?? {})
        } else notification(message.method, message.params ?? {})
        return
      }
      const call = this.#rpc.get(message.id)
      if (!call) return
      this.#rpc.delete(message.id)
      if (message.error || !Object.hasOwn(message, 'result')) call.reject(new Error('codex_rpc_rejected'))
      else call.resolve(message.result)
    }
    this.onData = chunk => {
      if (this.closed) return
      try {
        this.#buffer += this.#decoder.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
        for (;;) {
          const newline = this.#buffer.indexOf('\n')
          if (newline < 0) break
          if (newline > 4_000_000) throw new Error('oversize_frame')
          const line = this.#buffer.slice(0, newline).trim()
          this.#buffer = this.#buffer.slice(newline + 1)
          if (line) receive(JSON.parse(line))
        }
        if (this.#buffer.length > 4_000_000) throw new Error('oversize_frame')
      } catch { this.disconnect() }
    }
    readable.on('data', this.onData)
    readable.on('end', this.disconnect)
    readable.on('close', this.disconnect)
    readable.on('error', this.disconnect)
    writable.on('close', this.disconnect)
    writable.on('error', this.disconnect)
  }

  write(message) {
    if (this.closed) throw new Error('codex_transport_closed')
    this.output.write(JSON.stringify(message) + '\n', error => { if (error) this.disconnect() })
  }

  call(method, params) {
    if (this.closed) return Promise.reject(new Error('codex_transport_closed'))
    const id = ++this.#serial
    let timer
    return new Promise((resolve, reject) => {
      this.#rpc.set(id, { resolve, reject })
      timer = setTimeout(() => { this.#rpc.delete(id); reject(new Error('codex_rpc_timeout')) }, this.timeout)
      try { this.write({ id, method, params }) }
      catch { this.#rpc.delete(id); reject(new Error('codex_transport_closed')) }
    }).finally(() => clearTimeout(timer))
  }

  close() {
    this.disconnect()
    this.input.off('data', this.onData)
    this.input.off('end', this.disconnect)
    this.input.off('close', this.disconnect)
    this.input.off('error', this.disconnect)
    this.output.off('error', this.disconnect)
    this.output.off('close', this.disconnect)
  }
}

function session({ readable, writable, journal = new Map(), timeoutMs = 10000 }, synthetic) {
  let active = null
  let initialized = null
  const review = (record, code) => ({
    ...record, state: 'interrupted_needs_review', code,
  })
  const settle = (record, state, code, text) => {
    const next = { ...record, state, code }
    if (text !== undefined) next.text = text
    journal.set(next.operationId, next)
    if (active?.record.operationId === next.operationId) {
      const current = active
      active = null
      clearTimeout(current.timer)
      current.resolve({ ...next })
    }
    return next
  }

  function apply(method, params) {
    if (method === 'client/requestRefused' && active && !params.threadId) {
      settle(active.record,'interrupted_needs_review','server_action_refused')
      return
    }
    if (!active || params.threadId !== active.record.threadId) return
    const id = method === 'turn/completed' ? params.turn?.id : params.turnId
    if (!active.record.turnId) {
      if (active.early.length >= 100) settle(active.record,'interrupted_needs_review','receipt_buffer_limit')
      else active.early.push([method,params])
      return
    }
    if (id !== active.record.turnId) return
    const record = active.record
    switch (method) {
      case 'model/rerouted':
      case 'error':
      case 'client/requestRefused':
        settle(record, 'interrupted_needs_review',
          method === 'error' && params.willRetry ? 'provider_retry' : method)
        return
      case 'item/completed': {
        const item = params.item
        if (item?.type !== 'agentMessage' || item.phase !== 'final_answer') return
        if (!item.id || typeof item.text !== 'string' || !item.text.trim()) {
          settle(record,'interrupted_needs_review','invalid_final_item'); return
        }
        if (active.answer && (active.answer.id !== item.id || active.answer.text !== item.text)) {
          settle(record,'interrupted_needs_review','conflicting_final_items'); return
        }
        active.answer = { id: item.id, text: item.text }
        return
      }
      case 'turn/completed':
        if (params.turn.status === 'completed' && !params.turn.error && active.answer) {
          settle(record,'completed','matched_terminal_receipt',active.answer.text)
        } else settle(record,'interrupted_needs_review','incomplete_or_failed_turn')
    }
  }

  const wire = new Wire(readable,writable,timeoutMs,apply,() => {
    if (active) settle(active.record,'interrupted_needs_review','transport_closed')
  })
  function initialize() {
    if (!initialized) initialized = wire.call('initialize', {
      clientInfo: { name: 'ai_room', title: 'AI Room', version: '1' },
      capabilities: { experimentalApi: false },
    }).then(() => wire.write({ method: 'initialized' }))
    return initialized
  }

  // Explicit read probe for a caller-owned connection. Never invoked by inspect or dispatch.
  // account/read(false) requests no proactive refresh; the provider may still use the network.
  async function readSessionStatus({selection} = {}) {
    const report = snapshot({selection})
    report.facts = { ...report.facts, observationSource:synthetic ? 'in_memory_fixture' : 'attached_app_server',
      accountKind:null, plan:null, ordinaryUsageAllowed:null, spendControlReached:null,
      hasCredits:null, autoReloadEnabled:null, catalog:[], catalogComplete:false,
      selectedModelInCatalog:null, selectedEffortInCatalog:null }
    try {
      await initialize()
      const {account} = await wire.call('account/read',{refreshToken:false})
      report.facts.accountKind = ['chatgpt','apiKey','amazonBedrock','gcp'].includes(account?.type)
        ? account.type : null
      if (account?.type !== 'chatgpt') {
        return {...report,code:'chatgpt_account_unconfirmed',reason:'当前入口未识别 ChatGPT 账号。'}
      }
      const plan = ['free','go','plus','prolite','pro','team','business','enterprise','edu'].includes(account.planType)
        ? account.planType : null
      report.facts.plan = plan
      if (!['plus','prolite','pro'].includes(plan)) {
        return {...report,code:'personal_subscription_unconfirmed',reason:'当前计划无法确认为目标个人订阅。'}
      }
      if (!synthetic) report.facts.subscriptionObserved = true
      const limits = await wire.call('account/rateLimits/read',{excludeResetCreditDetails:true})
      const bucket = limits?.rateLimitsByLimitId?.codex ??
        (limits?.rateLimits?.limitId === 'codex' ? limits.rateLimits : null)
      for (const [key,value] of Object.entries({
        ordinaryUsageAllowed:bucket?.ordinaryUsageAllowed,spendControlReached:bucket?.spendControlReached,
        hasCredits:bucket?.credits?.hasCredits,
      })) report.facts[key] = typeof value === 'boolean' ? value : null
      if (!synthetic) report.facts.creditsObserved = report.facts.hasCredits !== null
      let cursor
      const seen = new Set()
      do {
        const page = await wire.call('model/list',{limit:100,includeHidden:false,...(cursor ? {cursor} : {})})
        if (!Array.isArray(page?.data)) break
        for (const entry of page.data) {
          if (!explicitValue(entry?.model) || report.facts.catalog.length >= 512) continue
          const efforts = Array.isArray(entry.supportedReasoningEfforts)
            ? entry.supportedReasoningEfforts.map(row => row?.reasoningEffort).filter(explicitValue) : []
          report.facts.catalog.push({model:entry.model, efforts})
          if (selected(selection) && entry.model === selection.model) {
            report.facts.selectedModelInCatalog = true
            report.facts.selectedEffortInCatalog = efforts.includes(selection.effort)
          }
        }
        if (page.nextCursor === null) {
          report.facts.catalogComplete = report.facts.catalog.length < 512
          if (selected(selection) && report.facts.catalogComplete) report.facts.selectedModelInCatalog ??= false
          break
        }
        cursor = page.nextCursor
        if (typeof cursor !== 'string' || !cursor || seen.has(cursor) || seen.size >= 32) break
        seen.add(cursor)
      } while (cursor)
      report.code = 'subscription_guard_unverified'
      report.reason = '已识别个人 ChatGPT 订阅。额度快照没有本轮禁止扣 credits 的约束，未派发。'
      return report
    } catch { return {...report,code:'status_unavailable',reason:'未能完整读取会话状态，保持阻断。'} }
  }

  async function dispatch({ operationId, selection, text }) {
    if (!identifier(operationId) || !selected(selection) || typeof text !== 'string' || !text.trim())
      return blocked('invalid_dispatch','派发编号、文本与手选型号和档位均须明确。')
    if (!synthetic) return inspect({selection})
    // Claim synchronously before the first await. Re-open only with the original journal.
    const requestDigest = createHash('sha256').update(JSON.stringify([selection.model,selection.effort,text])).digest('hex')
    const existing = journal.get(operationId)
    if (existing) {
      if (existing.requestDigest !== requestDigest || existing.source !== 'in_memory_fixture') {
        return blocked('operation_conflict','同一派发编号绑定的来源、消息或手选参数不同。')
      }
      if (existing.state === 'pending') return review(existing,'already_claimed')
      return { ...existing }
    }
    if (active) return blocked('busy','Codex 正在等待原轮次结果。')
    const record = { provider:'codex', operationId, clientUserMessageId:randomUUID(), source:'in_memory_fixture',
      model:selection.model, effort:selection.effort, requestDigest, state:'pending', threadId:null, turnId:null }
    journal.set(operationId,record)
    let resolve
    const result = new Promise(done => { resolve=done })
    const current = { record, resolve, early:[], answer:null }
    active = current
    current.timer = setTimeout(() => {
      if (active === current) settle(current.record,'interrupted_needs_review','receipt_timeout')
    },timeoutMs)
    try {
      await initialize()
      if (active !== current) return result
      const { thread, model, reasoningEffort } = await wire.call('thread/start', {
        model: selection.model, approvalPolicy:'never', sandbox:'read-only',
        config:{ model_reasoning_effort:selection.effort }, ephemeral:false,
      })
      if (active !== current) return result
      if (!identifier(thread?.id) || model !== selection.model || reasoningEffort !== selection.effort) {
        settle(record,'blocked','thread_selection_mismatch')
        return result
      }
      current.record = { ...record, threadId:thread.id, selectionEvidence:'thread_start_response_and_turn_request' }
      journal.set(operationId,current.record)
      const reply = await wire.call('turn/start', {
        threadId:thread.id, clientUserMessageId:record.clientUserMessageId, model:selection.model, effort:selection.effort,
        approvalPolicy:'never', sandboxPolicy:{type:'readOnly'},
        input:[{type:'text',text,text_elements:[]}],
      })
      if (active !== current) return result
      if (!identifier(reply?.turn?.id)) {
        settle(current.record,'interrupted_needs_review','turn_id_unconfirmed')
        return result
      }
      current.record = { ...current.record, turnId:reply.turn.id }
      journal.set(operationId,current.record)
      for (const [method,params] of current.early) apply(method,params)
    } catch {
      if (active === current) settle(current.record,'interrupted_needs_review','rpc_unresolved')
    }
    return result
  }

  async function reconcile(operationId) {
    const record = journal.get(operationId)
    if (!record) return blocked('journal_missing','找不到原派发记录。')
    const expectedSource = synthetic ? 'in_memory_fixture' : 'codex_app_server'
    if (record.source !== expectedSource || record.provider !== 'codex' || record.operationId !== operationId) {
      return { provider:'codex', state:'interrupted_needs_review', code:'source_mismatch' }
    }
    if (record.state === 'completed' || record.state === 'blocked') return { ...record }
    if (active || !record.threadId || !record.turnId) return review(record,'original_turn_unresolved')
    try {
      await initialize()
      const answer = await wire.call('thread/read',{threadId:record.threadId,includeTurns:true})
      const turn = answer?.thread?.id === record.threadId &&
        answer.thread.turns?.find(item => item.id === record.turnId)
      const finals = turn?.items?.filter(item => item.type === 'agentMessage' && item.phase === 'final_answer')
      // A retry or model-change stop must never be cleared merely by a later successful terminal status.
      if (['transport_closed','receipt_timeout','rpc_unresolved','already_claimed'].includes(record.code) &&
          turn?.status === 'completed' && !turn.error && finals?.length === 1 && finals[0].id &&
          typeof finals[0].text === 'string' && finals[0].text.trim()) {
        const recovered = { ...review(record,'original_terminal_found'), terminalObserved:'completed',
          candidateText:finals[0].text }
        journal.set(operationId,recovered)
        return { ...recovered }
      }
    } catch { return review(record,'readback_unavailable') }
    return review(record,'readback_inconclusive')
  }
  return { readSessionStatus, dispatch, reconcile, close:() => wire.close() }
}

// Attaching does not start a child, authenticate, renew credentials or submit RPCs.
export const attachCodex = options => session(options,false)

// In-memory peer for contract tests, deliberately separate from attaching arbitrary stdio.
export function createCodexMemoryLink({ journal, timeoutMs } = {}) {
  const toClient = new PassThrough()
  const toPeer = new PassThrough()
  const client = session({readable:toClient,writable:toPeer,journal,timeoutMs},true)
  return { client, toClient, toPeer }
}

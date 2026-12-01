import {deepFreeze} from '../local-ledger.ts'
import {availableScenarios, canDelegate, choices, delegatedChoice, nativeChoice, nativeProfiles, scenarioNames} from './contract.ts'
import type {Choice, Command, Evidence, Kind, NativeHandshake, NativePlan, NativeProfile, RoomEvent, RoomPort, Scenario, Snapshot, Source, Task} from './contract.ts'
import {readMockSessionSelection, reviewMockReceipt} from './receipt.ts'
import {assessChildReceipt, isChildReceiptPacket, sameChildBinding as sameBinding} from './scoped-receipt.ts'
import type {ChildBinding, ChildReceiptPacket} from './scoped-receipt.ts'

function samePair(a: Choice | null, b: Choice | null): boolean {
  return a !== null && b !== null && a.id === b.id && a.model === b.model && a.tier === b.tier &&
    a.modelId === b.modelId && a.effort === b.effort
}
const textValue = (x: unknown): x is string => typeof x === 'string' && x.trim().length > 0
const plannable = (t: Task) => t.status === 'planned' || t.status === 'blocked'
const isScenario = (x: unknown): x is Scenario => typeof x === 'string' && Object.hasOwn(scenarioNames, x)
const isSource = (x: unknown): x is Source => x === 'yan' || x === 'parent' || x === 'inherit'
const isChoice = (x: unknown): x is Choice => {
  const c = x as Partial<Choice> | null
  return !!c && [c.id, c.model, c.tier, c.modelId, c.effort].every(textValue)
}
const isProfile = (x: unknown): x is NativeProfile => typeof x === 'string' && Object.hasOwn(nativeProfiles,x)
function nativePlan(profile: NativeProfile, taskId: string, target: Choice, parentChoice: Choice): NativePlan {
  const {provider,kind,source} = nativeProfiles[profile]
  const root = 'fixture-' + provider + '-parent'
  const sharedRoot = profile === 'codex_fork' || profile === 'codex_turn'
  const binding: ChildBinding = {provider,taskId,sessionId:sharedRoot ? root : 'fixture-' + provider + '-session-' + taskId,
    operationId: taskId + '/send', threadId: 'fixture-' + provider + '-thread-' + taskId,
    turnId:'fixture-turn-' + taskId}
  let rawModel: string | null = target.modelId
  let rawEffort: string | null = target.effort
  switch (profile) {
    case 'claude_alias': rawModel = 'sonnet'; rawEffort = null; break
    case 'claude_inherit':
    case 'agy_inherit': rawModel = 'inherit'; rawEffort = null; break
    case 'agy_tier': rawModel = 'pro'; rawEffort = null; break
    case 'codex_fork':
    case 'codex_agent_inherit': rawModel = null; rawEffort = null; break
    case 'codex_model_only': rawEffort = null; break
  }
  const parentSelection = provider === 'codex' ? {modelId:'fixture-codex-model-A',effort:'high'} :
    provider === 'claude' ? {modelId:parentChoice.modelId,effort:parentChoice.effort} : null
  return {profile,provider,kind,assignedBy:source === 'parent' ? 'parent' : 'yan',target,rawModel,rawEffort,binding,parentSessionId:root,parentSelection,
    forkedFromThreadId:profile === 'codex_fork' ? root + '-thread' : null}
}

// Independently supplied fixture observations. The raw selector cannot supply a missing result.
function fixturePair(p: NativePlan): readonly [string,string] | undefined {
  if (p.provider === 'claude') return mockStatusLines[p.target.id]
  if (p.profile === 'codex_fork' || p.profile === 'codex_agent_inherit') return ['fixture-codex-model-A','high']
  return p.provider === 'codex' ? ['fixture-codex-model-B','medium'] : ['fixture-agy-model-A','high']
}
function alternateModel(p: NativePlan): string {
  return p.provider === 'claude' ? (p.target.modelId === 'claude-opus-5-5' ? 'claude-sonnet-4-6' : 'claude-opus-5-5')
    : 'fixture-' + p.provider + '-alternate'
}
function nativeHandshake(p: NativePlan, scene: Scenario): NativeHandshake {
  const [model,effort] = fixturePair(p) ?? []
  const onlySelector = scene === 'alias_only' || p.profile === 'agy_tier' || p.profile === 'agy_inherit'
  const reportedModel = onlySelector || scene === 'unknown_model' ? null :
    scene === 'allowed_replacement' || scene === 'reroute' ? alternateModel(p) : model ?? null
  const reportedEffort = onlySelector || scene === 'unknown_effort' ? null :
    scene === 'downgrade' ? (effort === 'high' ? 'medium' : 'low') : effort ?? null
  const binding = scene === 'foreign_scope' ? {...p.binding,threadId:p.binding.threadId + '/sibling'} : p.binding
  return {binding,rawModel:p.rawModel,rawEffort:p.rawEffort,reportedModel,reportedEffort,matched:sameBinding(p.binding,binding)}
}
function nativePackets(p: NativePlan, scene: Scenario): ChildReceiptPacket[] {
  const pair = fixturePair(p)
  const receipt: ChildReceiptPacket = {kind:'child_result',binding:p.binding,status:'completed',modelId:pair?.[0],effort:pair?.[1]}
  const aggregate: ChildReceiptPacket = {kind:'model_summary',binding:p.binding,models:[pair?.[0] ?? 'fixture-other',alternateModel(p)]}
  switch (scene) {
    case 'summary_only': return [aggregate]
    case 'summary_with_child': return [aggregate,receipt]
    case 'branch_only': return [{kind:'branch',binding:p.binding}]
    case 'foreign_child_receipt': return [{...receipt,binding:{...p.binding,threadId:p.binding.threadId + '/sibling',turnId:p.binding.turnId + '/other'}}]
    case 'post_reroute': return [{kind:'replacement',binding:p.binding,modelId:alternateModel(p)}]
    case 'post_downgrade': return [{...receipt,effort:pair?.[1] === 'high' ? 'medium' : 'low'}]
    case 'post_unknown': return [{kind:'child_result',binding:p.binding,status:'completed',modelId:pair?.[0]}]
    default: return [receipt]
  }
}

// Each check is scoped only to this proposed operation. Never constrain a different child's choice.
const mockStatusLines: Readonly<Record<string, readonly [string,string]>> = {
  'opus-high': ['claude-opus-5-5','high'], 'opus-medium': ['claude-opus-5-5','medium'],
  'sonnet-medium': ['claude-sonnet-4-6','medium'], 'sonnet-high': ['claude-sonnet-4-6','high'],
}
function parentAllows(parentTaskId: string | null | undefined, tasks: readonly Task[]): boolean {
  return parentTaskId == null || tasks.some(t => t.id === parentTaskId && canDelegate(t))
}
function claudeSessionReadback(opId: string, choice: Choice, scenario: Scenario) {
  const [reportedModel, reportedEffort] = Object.hasOwn(mockStatusLines,choice.id) ? mockStatusLines[choice.id] : []
  const packet = {operationId: scenario === 'foreign_scope' ? opId + '/unrelated' : opId,
    statusLine: {
      model: {id: scenario === 'unknown_model' ? undefined :
        scenario === 'reroute' ? choices.find(c => c.modelId !== choice.modelId)!.modelId : reportedModel},
      effort: {level: scenario === 'unknown_effort' ? undefined :
        scenario === 'downgrade' ? (choice.effort === 'high' ? 'medium' : 'low') : reportedEffort},
    }}
  return readMockSessionSelection(opId,packet)
}
export function preflight(task: Pick<Task, 'id' | 'choice' | 'scenario'> & {parentTaskId?: string|null; nativePlan?: NativePlan|null}, tasks: readonly Task[] = []): Evidence {
  const {choice, scenario, nativePlan:native} = task
  const handshake = native ? nativeHandshake(native,scenario) : null
  const fields = handshake ? {handshake,
    effectiveModel:handshake.matched ? handshake.reportedModel : null,
    effectiveEffort:handshake.matched ? handshake.reportedEffort : null} : claudeSessionReadback(task.id + '/send',choice,scenario)
  const operationId = task.id + '/send'
  const route: NonNullable<Evidence['route']> = {
    provider: native?.provider ?? 'claude',
    operationId: scenario === 'foreign_route' ? operationId + '/sibling' : operationId,
    channel: scenario === 'api_route' ? 'api_organization' : scenario === 'unknown_route' ? 'unknown' : 'personal_subscription',
  }
  const evidence: Evidence = {choice, ...fields, route,
    available: true, included: true, paidCredits: false, allowed: false, reason: ''}
  switch (scenario) {
    case 'unavailable': evidence.available = false; break
    case 'quota': evidence.included = false; break
    case 'payment_unknown': evidence.included = null; evidence.paidCredits = null; break
    case 'paid_credits': evidence.included = false; evidence.paidCredits = true; break
  }
  if (!parentAllows(task.parentTaskId,tasks)) evidence.reason = '所属母任务已经停止或结果未知。请先核对母任务。'
  else if (!isScenario(scenario) || (native ? !samePair(nativeChoice(native.profile,choice),choice) :
    !choices.some(c => samePair(choice, c)))) evidence.reason = '组合或模拟条件不受支持，请核对选择。'
  else if (!evidence.available) evidence.reason = '所选型号不可用。'
  else if (scenario === 'foreign_scope') evidence.reason = '状态行未关联本次操作。母对话或其他子任务的型号与档位不能用于本次预检。'
  else if (native && scenario === 'allowed_replacement') evidence.reason = '允许列表替换了原指派的型号，此子任务已在派发前停止。'
  else if (native && !evidence.effectiveModel && (scenario === 'alias_only' || native.profile === 'agy_tier' || native.profile === 'agy_inherit'))
    evidence.reason = '只有原生家族、档位或继承信息，无法确认指定完整型号。可另行评估可指定完整目标的独立会话。'
  else if (!evidence.effectiveModel) evidence.reason = '发送前缺少有效的具体型号。'
  else if (!evidence.effectiveEffort) evidence.reason = '发送前缺少有效推理档位。'
  else if (evidence.effectiveModel !== choice.modelId) evidence.reason = '发送前解析到了其他型号。'
  else if (evidence.effectiveEffort !== choice.effort) evidence.reason = '发送前解析的推理档位已降低。'
  else if (route.operationId !== operationId) evidence.reason = '渠道证据属于其他操作。'
  else if (route.channel === 'unknown') evidence.reason = '本次派发的用量渠道未知。'
  else if (route.channel !== 'personal_subscription') evidence.reason = '本次派发指向 API 组织渠道。仅允许个人订阅。'
  else if (evidence.paidCredits === true) evidence.reason = '该操作需要扣除已有付费余额。'
  else if (evidence.included === null || evidence.paidCredits === null) evidence.reason = '无法确认仅使用订阅包含的额度。'
  else if (!evidence.included) evidence.reason = '订阅包含的额度不足。'
  else { evidence.allowed = true; evidence.reason = '此模拟操作的型号、档位、可用性和订阅额度已核对。' }
  return evidence
}

const storageKey = 'ai-room:p1:claude-delegation:v1'
const empty = (): Snapshot => ({seq: 0, parent: null, tasks: [], events: [], previews:{}, realRequests: 0, simulatedSends: 0})
function present(state: Snapshot): Snapshot {
  const previews = Object.fromEntries(state.tasks.map(t => [t.id,t.status === 'planned' ? preflight(t,state.tasks) : t.prepared]))
  return deepFreeze({...state,previews})
}
const corrupt = (): never => { throw new Error('委派账本不完整或状态矛盾。已保留原记录，请核对。') }
function validEvidence(e: Evidence | undefined, t: Task, allowed: boolean, legacy: boolean): e is Evidence {
  if (!e || !isChoice(e.choice) || !samePair(t.choice, e.choice) || e.allowed !== allowed || !textValue(e.reason)) return false
  if (e.route === undefined) {
    if (!legacy) return false
  } else {
    const route = e.route
    if (!route || route.provider !== (t.nativePlan?.provider ?? 'claude') ||
      !textValue(route.operationId) || !['personal_subscription','api_organization','unknown'].includes(route.channel)) return false
    if (allowed && (route.channel !== 'personal_subscription' || route.operationId !== t.id + '/send')) return false
  }
  const boolOrNull = (v: unknown) => v === null || typeof v === 'boolean'
  if (![e.available, e.included, e.paidCredits].every(boolOrNull) ||
    ![e.effectiveModel,e.effectiveEffort].every(v => v === null || textValue(v))) return false
  if (t.nativePlan) {
    const h = e.handshake
    if (!h || !sameBinding(h.binding,h.binding) || h.rawModel !== t.nativePlan.rawModel || h.rawEffort !== t.nativePlan.rawEffort ||
      typeof h.matched !== 'boolean' || h.matched !== sameBinding(t.nativePlan.binding,h.binding) ||
      ![h.reportedModel,h.reportedEffort].every(v => v === null || textValue(v)) ||
      e.effectiveModel !== (h.matched ? h.reportedModel : null) || e.effectiveEffort !== (h.matched ? h.reportedEffort : null)) return false
    const coarse = t.nativePlan.profile === 'agy_tier' || t.nativePlan.profile === 'agy_inherit' || t.scenario === 'alias_only'
    if (coarse && (allowed || h.reportedModel !== null || h.reportedEffort !== null)) return false
    if (t.scenario === 'unknown_model' && h.reportedModel !== null || t.scenario === 'unknown_effort' && h.reportedEffort !== null) return false
  } else if (e.handshake !== undefined) return false
  const matches = e.available === true && e.included === true && e.paidCredits === false &&
    e.effectiveModel === e.choice.modelId && e.effectiveEffort === e.choice.effort
  return !allowed || matches
}

// Replay only recorded facts. No mock provider or current model catalog participates in recovery.
function applyEvent(state: Snapshot, e: RoomEvent, legacy = false): Snapshot {
  if (!e || e.seq !== state.seq + 1 || !textValue(e.text) || !isChoice(e.choice) || !isSource(e.source)) return corrupt()
  const finished = {...state, seq: e.seq, events: [...state.events, e]}
  if (e.kind === 'parent_selection') {
    if (e.scope !== 'parent' || e.source !== 'yan' || e.taskId !== null || e.opId !== null) return corrupt()
    const newChoice = e.choice
    return {...finished, parent: newChoice, tasks: state.tasks.map(t => t.scope === 'parent' && plannable(t) ?
      {...t, choice: newChoice, status: 'planned', prepared: null, reason: ''} : t)}
  }
  if (e.kind === 'plan') {
    if (!state.parent || e.taskId !== 'task-' + e.seq || e.opId !== null || !['parent','child'].includes(e.scope ?? '') ||
      e.scope === 'parent' && (e.parentTaskId !== null || e.source !== 'yan' || !samePair(state.parent, e.choice)) ||
      e.source === 'inherit' && !samePair(state.parent, e.choice) ||
      e.parentTaskId !== null && !textValue(e.parentTaskId) || !parentAllows(e.parentTaskId,state.tasks)) return corrupt()
    const native = e.nativePlan
    if (native !== undefined) {
      if (!native || !isProfile(native.profile) || e.scope !== 'child' || nativeProfiles[native.profile].source !== e.source ||
        !isChoice(native.target) || !samePair(native.target,e.choice) || !samePair(nativeChoice(native.profile,state.parent),e.choice)) return corrupt()
      const expected = nativePlan(native.profile,e.taskId,e.choice,state.parent)
      if (native.kind !== expected.kind || native.provider !== expected.provider || native.rawModel !== expected.rawModel ||
        native.assignedBy !== expected.assignedBy || native.parentSelection?.modelId !== expected.parentSelection?.modelId ||
        native.parentSelection?.effort !== expected.parentSelection?.effort ||
        (!expected.parentSelection && native.parentSelection !== null) ||
        native.rawEffort !== expected.rawEffort || native.parentSessionId !== expected.parentSessionId ||
        native.forkedFromThreadId !== expected.forkedFromThreadId || !sameBinding(native.binding,expected.binding)) return corrupt()
    }
    const t: Task = {id:e.taskId, parentTaskId:e.parentTaskId ?? null, scope:e.scope!, text:e.text, source:e.source,
      choice:e.choice, scenario:'ready', status:'planned', reason:'', opId:null, receipt:null, basis:null,
      observedModel:null, observedEffort:null, prepared:null,nativePlan:native ?? null,nativeReceipt:null,nativeNotes:[]}
    return {...finished, tasks:[...state.tasks,t]}
  }
  const prior = state.tasks.find(t => t.id === e.taskId)
  if (!prior || prior.scope !== e.scope) return corrupt()
  const t = {...prior}
  if (e.kind !== 'child_selection' && (!samePair(t.choice,e.choice) || t.source !== e.source)) return corrupt()
  switch (e.kind) {
    case 'native_note':
      if (t.nativePlan?.provider !== 'antigravity' || e.sessionId !== t.nativePlan.binding.sessionId || e.opId !== null) return corrupt()
      t.nativeNotes = [...t.nativeNotes,{sessionId:e.sessionId,text:e.text,seq:e.seq}]; break
    case 'child_selection':
      if (t.nativePlan || t.scope !== 'child' || !plannable(t) || e.opId !== null || t.source === 'yan' && e.source !== 'yan' ||
          e.source === 'inherit' && !samePair(e.choice,state.parent)) return corrupt()
      Object.assign(t,{choice:e.choice,source:e.source,status:'planned',prepared:null,reason:''}); break
    case 'scenario':
      if (!plannable(t) || e.opId !== null || !isScenario(e.scenario) || !availableScenarios(t).includes(e.scenario)) return corrupt()
      Object.assign(t,{scenario:e.scenario,status:'planned',prepared:null,reason:''}); break
    case 'blocked':
      if (t.status !== 'planned' || e.opId !== null || !validEvidence(e.evidence,t,false,legacy)) return corrupt()
      Object.assign(t,{status:'blocked',reason:e.text,prepared:e.evidence}); break
    case 'dispatch':
      if (t.status !== 'planned' || !parentAllows(t.parentTaskId,state.tasks) || t.opId ||
        !['ready','ready_session_only','disconnect','post_reroute','post_downgrade','post_unknown','summary_only',
          'summary_with_child','foreign_child_receipt','branch_only'].includes(t.scenario) ||
        e.opId !== t.id + '/send' || !validEvidence(e.evidence,t,true,legacy)) return corrupt()
      // The durable intent is an unknown outcome until a separate receipt commits.
      Object.assign(t,{status:'interrupted_needs_review',opId:e.opId,reason:e.text,prepared:e.evidence})
      finished.simulatedSends++; break
    case 'receipt':
    case 'drift':
      if (t.status !== 'interrupted_needs_review' || !t.opId || e.opId !== t.opId || t.receipt !== null ||
        ![e.observedModel,e.observedEffort].every(x => x === null || textValue(x))) return corrupt()
      if (t.nativePlan) {
        if (!Array.isArray(e.nativeReceipt) || !e.nativeReceipt.every(isChildReceiptPacket)) return corrupt()
        const check = assessChildReceipt(t.nativePlan.binding,t.choice,e.nativeReceipt)
        if (check.confirmed !== (e.kind === 'receipt') || e.observedModel !== check.observedModel ||
          e.observedEffort !== check.observedEffort || e.basis !== (check.confirmed ? 'request_observation' : null)) return corrupt()
        t.nativeReceipt = e.nativeReceipt
      } else if (e.nativeReceipt !== undefined) return corrupt()
      if (e.kind === 'receipt') {
        // Early local drafts recorded an exact observed pair without an explicit basis.
        const reportedPair = (e.basis === 'request_observation' || e.basis === undefined) &&
          e.observedModel === t.choice.modelId && e.observedEffort === t.choice.effort
        const priorPair = t.scenario === 'ready_session_only' && e.basis === 'session_preflight' &&
          e.observedModel === null && e.observedEffort === null &&
          !!t.prepared && validEvidence(t.prepared,t,true,legacy)
        if (!reportedPair && !priorPair) return corrupt()
      } else if (e.basis != null) return corrupt()
      Object.assign(t,{status:e.kind === 'receipt' ? 'completed' : 'interrupted_needs_review',
        receipt:e.text,reason:e.text,observedModel:e.observedModel,observedEffort:e.observedEffort,
        basis:e.basis ?? (e.kind === 'receipt' ? 'request_observation' : null)})
      break
    case 'abort':
      if (t.status === 'aborted' || t.status === 'completed' || e.opId !== t.opId) return corrupt()
      Object.assign(t,{status:'aborted',reason:e.text}); break
    default: return corrupt()
  }
  return {...finished,tasks:state.tasks.map(old => old === prior ? t : old)}
}

function restore(raw: string | null): {state: Snapshot; legacyThrough: number} {
  if (raw === null) return {state: deepFreeze(empty()), legacyThrough: 0}
  const saved = JSON.parse(raw)
  if (!saved || !Array.isArray(saved.events) || ![1,2].includes(saved.version)) return corrupt()
  const legacyThrough = saved.version === 1 ? saved.events.length : saved.legacyThrough
  if (!Number.isSafeInteger(legacyThrough) || legacyThrough < 0 || legacyThrough > saved.events.length) return corrupt()
  const state = saved.events.reduce((prior: Snapshot, event: RoomEvent, i: number) =>
    applyEvent(prior,event,i < legacyThrough), empty())
  return {state: present(state), legacyThrough}
}

export function createRoomPort(storage: Pick<Storage,'getItem'|'setItem'>): RoomPort {
  let raw = storage.getItem(storageKey)
  const restored = restore(raw)
  let state = restored.state
  const listeners = new Set<() => void>()
  function commit(event: RoomEvent) {
    const next = present(applyEvent(state,event))
    const serialized = JSON.stringify({version:2,legacyThrough:restored.legacyThrough,events:next.events})
    // The preview holds a page-lifetime exclusive writer lock. This also rejects stale snapshots.
    if (storage.getItem(storageKey) !== raw) throw new Error('另一个页面已更新委派账本，请重开以核对。')
    storage.setItem(storageKey,serialized)
    raw = serialized
    state = next
  }
  function assigned(source: Source, text: string, choiceId?: string): Choice | undefined {
    if (source === 'yan') return choices.find(c => c.id === choiceId)
    if (choiceId !== undefined) return undefined
    if (source === 'parent') return delegatedChoice(text)
    if (source === 'inherit') return state.parent ?? undefined
    return undefined
  }
  function dispatch(command: Command): boolean {
    if (command.type === 'ack') {
      return state.tasks.some(t => t.id === command.taskId && t.opId === command.opId && t.status === 'completed')
    }
    if (command.expectSeq !== state.seq) return false
    if (command.type === 'select_parent') {
      const choice = choices.find(c => c.id === command.choiceId)
      if ('source' in command && command.source !== 'yan' || 'actor' in command && command.actor !== 'yan') return false
      if (!choice || samePair(choice,state.parent)) return false
      commit({seq:state.seq+1,kind:'parent_selection',text:'Yan 明确选择了母会话的型号与档位。',
        taskId:null,opId:null,choice,source:'yan',scope:'parent'})
      return true
    }
    if (command.type === 'plan') {
      if (!state.parent || !textValue(command.text) || !['parent','child'].includes(command.scope) || !isSource(command.source)) return false
      const isParent = command.scope === 'parent'
      if (isParent && (command.source !== 'yan' || command.choiceId !== undefined || command.parentTaskId !== undefined)) return false
      const profile = command.nativeProfile
      if (profile !== undefined && (!isProfile(profile) || isParent || command.choiceId !== undefined ||
        command.source !== nativeProfiles[profile].source)) return false
      const choice = profile ? nativeChoice(profile,state.parent) :
        isParent ? state.parent : assigned(command.source,command.text,command.choiceId)
      if (!choice) return false
      const parent = command.parentTaskId ? state.tasks.find(t => t.id === command.parentTaskId && t.scope === 'parent') : undefined
      if (command.parentTaskId !== undefined && (!parent || !canDelegate(parent))) return false
      const taskId = 'task-' + (state.seq+1)
      commit({seq:state.seq+1,kind:'plan',text:command.text,taskId,
        ...(profile ? {nativePlan:nativePlan(profile,taskId,choice,state.parent)} : {}),
        parentTaskId:parent?.id ?? null,scope:command.scope,source:command.source,choice,opId:null})
      return true
    }
    const t = state.tasks.find(task => task.id === command.taskId)
    if (!t) return false
    const event = (kind: Kind, message: string, extra: Partial<RoomEvent> = {}) => commit({
      seq:state.seq+1,kind,text:message,taskId:t.id,opId:t.opId,scope:t.scope,source:t.source,choice:t.choice,...extra,
    })
    if (command.type === 'native_note') {
      if (t.nativePlan?.provider !== 'antigravity' || command.sessionId !== t.nativePlan.binding.sessionId || !textValue(command.text)) return false
      event('native_note',command.text,{sessionId:command.sessionId,opId:null})
      return true
    }
    if (command.type === 'abort') {
      if (t.status === 'aborted' || t.status === 'completed') return false
      event('abort',t.opId ? 'Yan 已结束本地跟进，原派发仍保留。' : 'Yan 在模拟派发前中止。')
      return true
    }
    if (!plannable(t)) return false
    switch (command.type) {
      case 'select_child': {
        if (t.nativePlan || t.scope !== 'child' || t.source === 'yan' && command.source !== 'yan') return false
        const choice = assigned(command.source,t.text,command.choiceId)
        if (!choice || command.source === t.source && samePair(t.choice,choice)) return false
        event('child_selection','更新了这项子任务的可见计划。',{source:command.source,choice})
        return true
      }
      case 'scenario':
        if (!isScenario(command.scenario) || !availableScenarios(t).includes(command.scenario) || command.scenario === t.scenario) return false
        event('scenario',scenarioNames[command.scenario],{scenario:command.scenario}); return true
      case 'send': {
        if (t.status === 'blocked' || !parentAllows(t.parentTaskId,state.tasks)) return false
        const proof = preflight(t,state.tasks)
        if (!proof.allowed) {
          event('blocked',proof.reason,{evidence:proof})
          return true
        }
        const opId = t.id + '/send'
        event('dispatch','已记录一次模拟派发意图，结果未知。请核对；不会自动重发。',{opId,evidence:proof})
        if (t.scenario === 'disconnect') return true
        if (t.nativePlan) {
          const packets = nativePackets(t.nativePlan,t.scenario)
          const result = assessChildReceipt(t.nativePlan.binding,t.choice,packets)
          event(result.confirmed ? 'receipt' : 'drift',result.reason,{opId,nativeReceipt:packets,
            observedModel:result.observedModel,observedEffort:result.observedEffort,basis:result.confirmed ? 'request_observation' : null})
          return true
        }
        const mode = t.scenario === 'post_reroute' || t.scenario === 'post_downgrade' || t.scenario === 'post_unknown' ||
          t.scenario === 'ready_session_only' ? t.scenario : 'ready'
        const receipt = reviewMockReceipt({opId,modelId:t.choice.modelId,effort:t.choice.effort},mode,
          {operationId:opId,effectiveModel:proof.effectiveModel,effectiveEffort:proof.effectiveEffort})
        event(receipt.confirmed ? 'receipt' : 'drift',receipt.reason,
          {opId,observedModel:receipt.observedModel,observedEffort:receipt.observedEffort,basis:receipt.basis})
        return true
      }
      default: return false
    }
  }
  return {
    export: () => state,
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn) } },
    dispatch(command) {
      const seq = state.seq
      try { return dispatch(command) }
      finally { if (state.seq !== seq) for (const listener of listeners) listener() }
    },
  }
}

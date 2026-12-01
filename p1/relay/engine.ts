import { deepFreeze } from '../local-ledger.ts'
import { agents, agentNames, catalog, choiceLabel, plans, scenarioNames } from './contract.ts'
import type { Actor, Agent, Choice, Command, Kind, Port, RelayEvent, Scenario, Snapshot, Task } from './contract.ts'

type Store = Pick<Storage, 'getItem' | 'setItem'>
const storageKey = 'ai-room:p1:three-seat-relay:v1'
const native = { neon: null, claude: null, codex: null }
const isAgent = (v: unknown): v is Agent => agents.some(agent => agent === v)
const hasText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const validChoice = (v: unknown): v is Choice => isRecord(v) && hasText(v.id) && hasText(v.model) && hasText(v.tier) && Object.keys(v).length === 3

// Archive JSON may be pretty-printed or use a different key order.
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => sameValue(item, right[index]))
  }
  if (!isRecord(left) || !isRecord(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && sameValue(left[key], right[key]))
}

function initial(): Snapshot {
  return { events: [], task: null, selections: { neon: null, claude: null, codex: null },
    scenarios: { neon: 'ready', claude: 'ready', codex: 'ready' } }
}

const reasons: Record<Exclude<Scenario, 'ready'>, string> = {
  unavailable: '所选模型当前不可用', unsupported: '所选型号与档位组合不受支持',
  unsafe: '本次派发的具体型号、有效档位或套餐内渠道未确认', quota: '当前额度已耗尽',
}
const open = (t: Task | null): t is Task => t !== null && t.status !== 'aborted' && t.status !== 'completed'
const operation = (t: Task) => t.id + '/' + t.agent
const records = (s: Snapshot, task: Task) => s.events.filter(e => e.task_id === task.id)

function catalogMatch(s: Snapshot, agent: Agent): boolean {
  return catalog[agent].some(c => sameValue(c, s.selections[agent]))
}
const legacyUnsafe = '零额外计费或整轮禁回退条件未确认'
function gate(s: Snapshot, agent: Agent, catalogMatched: boolean, legacy = false): string | null {
  const seat = agentNames[agent]
  const choice = s.selections[agent]
  if (!choice) return '请先为 ' + seat + ' 手动选择模型和档位。'
  if (!catalogMatched) {
    return seat + ' 上次选择的组合已退出模拟目录，请手动重新选择。'
  }
  const scenario = s.scenarios[agent]
  return scenario === 'ready' ? null : seat + ' · ' + choiceLabel(choice) + '：' + (legacy && scenario === 'unsafe' ? legacyUnsafe : reasons[scenario]) + '。'
}

function decisionPending(log: RelayEvent[]) {
  return log.some(e => e.kind === 'decision_required') && !log.some(e => e.kind === 'decision')
}

function stageInputs(log: RelayEvent[]) {
  const original = log.find(e => e.kind === 'original')!
  const products = log.filter(e => e.kind === 'artifact')
  const handoffs = log.filter(e => e.kind === 'handoff')
  return { original, products, handoffs }
}

// Only live execution enters this function. Restores read the stored artifact bytes.
function stageOutput(task: Task, { original, products, handoffs }: ReturnType<typeof stageInputs>) {
  let name: string
  let text: string
  if (task.agent === 'neon') {
    name = '需求清单.md'
    text = ['# 需求清单', 'Yan 原文（' + original.event_id + '）', original.text,
      '', '交付给 Claude：把上面的原文整理为一份执行稿，保留来源编号。',
      '验收条件：Codex 可从执行稿追溯本清单及原文，并核对交接记录。'].join('\n')
  } else if (task.agent === 'claude') {
    const spec = products.find(e => e.agent === 'neon')!
    name = '执行稿.md'
    text = ['# 执行稿', '来源：' + spec.attachments[0].name + '（' + spec.event_id + '）',
      '交接：' + handoffs[0].event_id, '', '已整理的需求原文', original.text,
      '', '原文索引：' + original.event_id, '验收方式：逐字核对原文并检查接力链。'].join('\n')
  } else {
    const spec = products.find(e => e.agent === 'neon')!
    const draft = products.find(e => e.agent === 'claude')!
    const checks: [string, boolean][] = [
      ['需求清单和执行稿均保留 Yan 原文', [spec, draft].every(e => e.attachments[0].text.includes(original.text))],
      ['执行稿引用需求清单', draft.refs.includes(spec.event_id) && draft.attachments[0].text.includes(spec.event_id)],
      ['两次交接均引用已保存的产物', handoffs.length === 2 &&
        handoffs[0].handoff_refs.includes(spec.event_id) && handoffs[1].handoff_refs.includes(draft.event_id)],
    ]
    if (checks.some(([, passed]) => !passed)) throw new Error('验收依据不完整，接力已停止。')
    name = '验收报告.md'
    text = ['# 验收报告', '任务：' + task.id, ...checks.map(([label]) => '通过：' + label),
      '原文和产物索引：' + [original, spec, draft].map(e => e.event_id).join('、')].join('\n')
  }
  return { name, text }
}

function recordedOutput(event: RelayEvent) {
  const file = event.attachments?.[0]
  if (event.kind !== 'artifact' || event.attachments?.length !== 1 || !file ||
      !hasText(file.name) || !hasText(file.text)) throw new Error('缺少可核对的本地执行产物。')
  return { name: file.name, text: file.text }
}

// A synchronous corruption check for local storage. Stable across changes to the
// fixture worker; exported archives additionally hash their full JSONL with SHA-256.
function outputId(op: string, inputs: ReturnType<typeof stageInputs>, output: { name: string; text: string }) {
  const content = JSON.stringify([op, inputs.original.text,
    inputs.products.map(e => e.attachments[0].id), inputs.handoffs.map(e => e.event_id), output.name, output.text])
  let checksum = 2166136261
  for (let index = 0; index < content.length; index++) {
    checksum = Math.imul(checksum ^ content.charCodeAt(index), 16777619)
  }
  return op + '/output-' + (checksum >>> 0).toString(16).padStart(8, '0')
}

type Extras = Partial<Pick<RelayEvent, 'agent' | 'choice' | 'op_id' | 'refs' | 'attachments' | 'handoff_refs' | 'task_id' | 'plan' | 'condition' | 'approved' | 'catalog_match'>>

// One transition returns one storage transaction. Dispatch intent, execution evidence
// and receipt always go through three different transitions and durable commits.
function transition(prior: Snapshot, cmd: Command, historical?: RelayEvent, legacy = false): Snapshot | null {
  const s: Snapshot = { ...prior }
  const added: RelayEvent[] = []
  function match(agent: Agent) {
    if (!historical) return catalogMatch(s, agent)
    if (typeof historical.catalog_match !== 'boolean') throw new Error('缺少当时的模拟型号目录核对结果。')
    return s.selections[agent] !== null && historical.catalog_match
  }
  function add(actor: Actor, kind: Kind, text: string, extra: Extras = {}) {
    const seq = prior.events.length + added.length + 1
    const event: RelayEvent = { event_id: 'evt-' + seq, seq, task_id: s.task?.id ?? null,
      idempotency_key: extra.op_id && ['dispatch', 'artifact', 'receipt', 'handoff', 'complete'].includes(kind)
        ? extra.op_id + '/' + kind : 'event-' + seq + '/' + kind,
      actor, kind, text, agent: s.task?.agent ?? null, choice: null, op_id: null,
      refs: [], attachments: [], handoff_refs: [], native_session_map: { ...native }, ...extra }
    added.push(event)
    return event
  }

  if (cmd.type === 'select' || cmd.type === 'condition') {
    if (!isAgent(cmd.agent)) return null
    if (cmd.type === 'select') {
      // Preserve historical pairs even if the current catalog retires or renames their ID.
      const specified = historical ? historical.choice : catalog[cmd.agent].find(c => c.id === cmd.choiceId)
      if (!validChoice(specified) || specified.id !== cmd.choiceId || sameValue(specified, s.selections[cmd.agent])) return null
      const choice = { ...specified }
      s.selections = { ...s.selections, [cmd.agent]: choice }
      if (!match(cmd.agent)) return null
      add('yan', 'selection', '手动选择 ' + agentNames[cmd.agent] + ' · ' + choiceLabel(choice),
        { task_id: null, agent: cmd.agent, choice, catalog_match: true })
    } else {
      if (!Object.hasOwn(scenarioNames, cmd.scenario) || s.scenarios[cmd.agent] === cmd.scenario) return null
      add('yan', 'condition', agentNames[cmd.agent] + ' · ' + scenarioNames[cmd.scenario],
        { task_id: null, agent: cmd.agent, condition: cmd.scenario, catalog_match: match(cmd.agent) })
      s.scenarios = { ...s.scenarios, [cmd.agent]: cmd.scenario }
    }
    const task = s.task
    // Latch an adverse condition in the same commit, even if the user immediately
    // switches the fixture back to ready before the automatic tick gets its turn.
    if (task?.agent === cmd.agent && cmd.type === 'condition' && cmd.scenario !== 'ready' &&
        (task.status === 'ready' || task.status === 'dispatched')) {
      const problem = gate(s, task.agent, match(task.agent), legacy)!
      if (task.status === 'ready') {
        add('system', 'blocked', problem, { choice: s.selections[task.agent], catalog_match: match(task.agent) })
        s.task = { ...task, status: 'blocked', reason: problem, canResume: false }
      } else {
        const intent = records(s, task).find(e => e.kind === 'dispatch' && e.op_id === task.opId)!
        const why = agentNames[task.agent] + ' 的席位条件变为「' + scenarioNames[cmd.scenario] + '」。'
          + '已记录派发，执行结果未知；没有可核对的产物，不能再次执行。'
        add('system', 'interrupted', why, { op_id: task.opId, choice: intent.choice,
          refs: [intent.event_id], catalog_match: match(task.agent) })
        s.task = { ...task, status: 'interrupted_needs_review', reason: why, canResume: false }
      }
    }
    if (task && task.agent === cmd.agent && (task.status === 'blocked' ||
        (task.status === 'interrupted_needs_review' && !task.opId))) {
      const problem = gate(s, task.agent, match(task.agent), legacy)
      s.task = { ...task, canResume: !problem || decisionPending(records(s, task)),
        reason: problem ?? '条件已更新，等待 Yan 确认继续。' }
    }
  } else if (cmd.type === 'start') {
    if (open(s.task) || cmd.expectSeq !== prior.events.length || !hasText(cmd.text) || !Object.hasOwn(plans, cmd.plan)) return null
    s.task = { id: 'task-' + (prior.events.length + 1), agent: 'neon', plan: cmd.plan,
      opId: null, status: 'ready', reason: '', canResume: false }
    add('yan', 'original', cmd.text, { plan: cmd.plan })
  } else {
    const task = s.task
    if (!open(task) || task.id !== cmd.taskId) return null
    if (cmd.type !== 'ack' && cmd.expectSeq !== prior.events.length) return null
    const log = records(prior, task)
    const op = operation(task)
    const dispatch = log.find(e => e.kind === 'dispatch' && e.op_id === op)
    const product = log.find(e => e.kind === 'artifact' && e.op_id === op)
    const pinned: Extras = { op_id: op, choice: dispatch?.choice ?? null }
    function confirmReceipt() {
      if (!product || !dispatch || log.some(e => e.kind === 'receipt' && e.op_id === op)) return false
      const receipt = add('system', 'receipt', '已核对模拟执行回执。', { ...pinned, refs: [product.event_id] })
      const next = agents[agents.indexOf(task!.agent) + 1] as Agent | undefined
      const trace = { ...pinned, refs: [receipt.event_id], handoff_refs: [product.event_id] }
      if (next) {
        add(task!.agent, 'handoff', '将《' + product.attachments[0].name + '》交给 ' + agentNames[next] + '。', trace)
        s.task = { ...task!, agent: next, status: 'ready', opId: null, canResume: false, reason: '' }
      } else {
        add('system', 'complete', 'Codex 已完成验收，三席接力结束。', trace)
        s.task = { ...task!, status: 'completed', canResume: false, reason: '' }
      }
      return true
    }
    function interrupt() {
      const matched = match(task!.agent)
      const preDispatchBlock = !task!.opId && !decisionPending(log) ? gate(s, task!.agent, matched, legacy) : null
      const why = task!.opId ? (product ? '已有本地执行产物。请核对后确认回执，无需再次执行。' :
        '已记录派发，执行结果未知；没有可核对的产物，不能再次执行。') :
        preDispatchBlock ? '接力已中断，本阶段尚未派发。' + preDispatchBlock :
        decisionPending(log) ? '执行前仍需 Yan 决定。请核对记录，再批准或拒绝。' :
          '接力已中断。请核对原文和记录，确认后再继续。'
      const ref = product ?? dispatch ?? log.at(-1)!
      add('system', 'interrupted', why, { op_id: task!.opId, choice: dispatch?.choice ?? null,
        refs: [ref.event_id], catalog_match: matched })
      s.task = { ...task!, status: 'interrupted_needs_review', reason: why,
        canResume: task!.opId ? Boolean(product) : !preDispatchBlock }
    }

    switch (cmd.type) {
      case 'tick':
        if (task.status === 'ready') {
          const matched = match(task.agent)
          const problem = gate(s, task.agent, matched, legacy)
          if (problem) {
            add('system', 'blocked', problem, { choice: s.selections[task.agent], catalog_match: matched })
            s.task = { ...task, status: 'blocked', reason: problem, canResume: false }
          } else if (task.plan === 'decision' && task.agent === 'claude' && !log.some(e => e.kind === 'decision')) {
            const why = '是否批准 Claude 按基米氖的需求清单制作本地模拟执行稿？'
            const handoff = log.find(e => e.kind === 'handoff' && e.agent === 'neon')!
            add('system', 'decision_required', why, { refs: [handoff.event_id], choice: s.selections.claude, catalog_match: matched })
            s.task = { ...task, status: 'awaiting_decision', reason: why }
          } else {
            if (dispatch) return null
            const refs = log.filter(e => ['original', 'artifact', 'handoff'].includes(e.kind)).map(e => e.event_id)
            add('system', 'dispatch', '派发给 ' + agentNames[task.agent] + '，已保存操作编号与手选组合。',
              { op_id: op, choice: s.selections[task.agent], refs, catalog_match: matched })
            s.task = { ...task, opId: op, status: 'dispatched', reason: '' }
          }
        } else if (task.status === 'dispatched' && dispatch && !product) {
          if ((task.plan === 'unknown' && task.agent === 'claude') || s.scenarios[task.agent] !== 'ready') interrupt()
          else {
            const inputs = stageInputs(log)
            const output = historical ? recordedOutput(historical) : stageOutput(task, inputs)
            const file = { id: outputId(op, inputs, output), ...output }
            const refs = [inputs.original, ...inputs.products, ...inputs.handoffs, dispatch].map(e => e.event_id)
            add(task.agent, 'artifact', '已保存《' + file.name + '》。', { ...pinned, refs, attachments: [file] })
            s.task = { ...task, status: 'executed' }
          }
        } else if (task.status === 'executed') {
          if (task.plan === 'lost_receipt' && task.agent === 'claude') interrupt()
          else if (!confirmReceipt()) return null
        } else return null
        break
      case 'ack':
        if (task.status !== 'executed' || cmd.opId !== op || (task.plan === 'lost_receipt' && task.agent === 'claude') || !confirmReceipt()) return null
        break
      case 'disconnect':
        if (task.status === 'interrupted_needs_review') return null
        interrupt()
        break
      case 'resume': {
        if (!['blocked', 'interrupted_needs_review'].includes(task.status)) return null
        if (task.opId && !product) return null
        const matched = match(task.agent)
        if (!task.opId && !decisionPending(log) && gate(s, task.agent, matched, legacy)) return null
        add('yan', 'resume', product ? '已核对持久产物，仅确认原操作回执。' : '已核对任务记录，继续原任务。',
          { op_id: task.opId, choice: dispatch?.choice ?? null, refs: [log.at(-1)!.event_id], catalog_match: matched })
        if (task.opId) {
          if (!confirmReceipt()) return null
        } else {
          const pending = decisionPending(log)
          s.task = { ...task, status: pending ? 'awaiting_decision' : 'ready', canResume: false,
            reason: pending ? log.find(e => e.kind === 'decision_required')!.text : '' }
        }
        break
      }
      case 'approve':
      case 'reject': {
        if (task.status !== 'awaiting_decision') return null
        const approved = cmd.type === 'approve'
        const decision = add('yan', 'decision', approved ? '批准制作本地执行稿。' : '拒绝执行，终止任务。',
          { approved, refs: [log.find(e => e.kind === 'decision_required')!.event_id] })
        if (!approved) add('system', 'abort', 'Yan 已拒绝，接力终止。', { refs: [decision.event_id] })
        s.task = { ...task, status: approved ? 'ready' : 'aborted', reason: decision.text, canResume: false }
        break
      }
      case 'abort':
        add('yan', 'abort', 'Yan 已中止任务，后续阶段不再派发。',
          { op_id: task.opId, choice: dispatch?.choice ?? null, refs: [log.at(-1)!.event_id] })
        s.task = { ...task, status: 'aborted', reason: 'Yan 已中止任务。', canResume: false }
        break
    }
  }
  return { ...s, events: [...prior.events, ...added] }
}

// Reconstruct the command that could have produced the first event of this transaction.
// Regenerating and comparing the whole batch also rejects truncated receipts and handoffs.
function recordedCommand(s: Snapshot, e: RelayEvent): Command | null {
  const expectSeq = s.events.length
  if (e.kind === 'selection' && isAgent(e.agent) && validChoice(e.choice))
    return { type: 'select', agent: e.agent, choiceId: e.choice.id }
  if (e.kind === 'condition' && isAgent(e.agent) && e.condition)
    return { type: 'condition', agent: e.agent, scenario: e.condition }
  if (e.kind === 'original' && e.plan) return { type: 'start', plan: e.plan, text: e.text, expectSeq }
  if (!s.task) return null
  const base = { taskId: s.task.id, expectSeq }
  switch (e.kind) {
    case 'dispatch': case 'artifact': case 'receipt': case 'blocked': case 'decision_required': return { type: 'tick', ...base }
    case 'interrupted': return { type: 'disconnect', ...base }
    case 'resume': return { type: 'resume', ...base }
    case 'decision': return typeof e.approved === 'boolean' ? { type: e.approved ? 'approve' : 'reject', ...base } : null
    case 'abort': return { type: 'abort', ...base }
    default: return null
  }
}

export function replay(events: readonly RelayEvent[]): Snapshot {
  if (!Array.isArray(events)) throw new Error('本地接力账本格式错误。')
  let state = initial()
  while (state.events.length < events.length) {
    const index = state.events.length
    const item: RelayEvent = events[index]
    const command = isRecord(item) ? recordedCommand(state, item) : null
    // A condition transaction can contain the stop event immediately after its header.
    const legacy = [item, events[index + 1]].some(e => e && (e.kind === 'blocked' || e.kind === 'interrupted') &&
      typeof e.text === 'string' && e.text.endsWith(legacyUnsafe + '。'))
    const next = command ? transition(state, command, item, legacy) : null
    if (!next || next.events.length <= index ||
        !next.events.slice(index).every((e, n) => sameValue(e, events[index + n]))) {
      throw new Error('本地接力账本在第 ' + (index + 1) + ' 条记录处不完整或不一致。')
    }
    state = next
  }
  return state
}

export function createRoomPort(storage: Store): Port {
  let raw = storage.getItem(storageKey)
  const stored: unknown = raw === null ? { version: 1, events: [] } : JSON.parse(raw)
  if (!isRecord(stored) || stored.version !== 1 || !Array.isArray(stored.events)) throw new Error('本地接力账本版本或格式错误。')
  let snapshot = replay(stored.events)
  // Current eligibility can change when a newer fixture catalog retires a model.
  // Keep the historical record unchanged and only refresh the action offered now.
  const pending = snapshot.task
  if (pending && !pending.opId && ['blocked', 'interrupted_needs_review'].includes(pending.status)
      && !decisionPending(records(snapshot, pending))) {
    const problem = gate(snapshot, pending.agent, catalogMatch(snapshot, pending.agent))
    snapshot = { ...snapshot, task: { ...pending, canResume: !problem,
      reason: problem || (pending.canResume ? pending.reason : '当前组合可用，等待 Yan 核对后继续。') } }
  }
  snapshot = deepFreeze(snapshot)
  const listeners = new Set<() => void>()
  let writeFailed = false
  function dispatch(command: Command) {
    if (writeFailed) throw new Error('上一次本地提交失败，请重新打开并核对。')
    // Test ownership before running any fixture work, including in stale instances.
    if (storage.getItem(storageKey) !== raw) throw new Error('本地账本已变化，请重新打开并核对。')
    const next = transition(snapshot, command)
    if (!next) return false
    const serialized = JSON.stringify({ version: 1, events: next.events })
    try {
      storage.setItem(storageKey, serialized)
    } catch (error) {
      writeFailed = true
      throw error
    }
    raw = serialized
    snapshot = deepFreeze(next)
    for (const listener of listeners) listener()
    return true
  }
  if (open(snapshot.task) && snapshot.task.status !== 'interrupted_needs_review') {
    dispatch({ type: 'disconnect', taskId: snapshot.task.id, expectSeq: snapshot.events.length })
  }
  return { export: () => snapshot, dispatch,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } } }
}

import { agents, plans, type Choice, type RelayEvent } from './contract.ts'

const format = 'ai-room-relay-jsonl'
const kinds = ['original', 'dispatch', 'artifact', 'receipt', 'handoff', 'decision_required',
  'decision', 'blocked', 'interrupted', 'resume', 'complete', 'abort']
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const isChoice = (v: unknown): v is Choice => isObject(v) && isText(v.id) && isText(v.model) && isText(v.tier)
const sameChoice = (a: Choice, b: Choice) => a.id === b.id && a.model === b.model && a.tier === b.tier
function check(test: unknown, detail: string): asserts test {
  if (!test) throw new Error('归档校验失败。' + detail)
}
async function digest(text: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

// Excerpts keep their original sequence numbers, including gaps for room-level settings.
// They are read-only and can never be passed to the live room for execution.
function validateTask(taskId: string, rows: unknown[]): RelayEvent[] {
  check(rows.length > 0, '缺少原始消息。')
  const ids = new Set<string>()
  const keys = new Set<string>()
  const attachments = new Set<string>()
  const steps = new Map<string, RelayEvent>()
  const events: RelayEvent[] = []
  let stage = 0
  let closed = false
  let stopped = false
  let decisionRequest: string | null = null
  let decision: 'approved' | 'rejected' | null = null
  for (const raw of rows) {
    check(isObject(raw) && raw.task_id === taskId && !closed, '任务编号或终态不符。')
    check(typeof raw.seq === 'number' && Number.isSafeInteger(raw.seq) && raw.seq > (events.at(-1)?.seq ?? 0)
      && raw.event_id === 'evt-' + raw.seq && !ids.has(raw.event_id), '事件序号无效。')
    check(isText(raw.idempotency_key) && !keys.has(raw.idempotency_key), '事件幂等键无效或重复。')
    check(typeof raw.kind === 'string' && kinds.includes(raw.kind) && isText(raw.text), '事件正文或类型无效。')
    check(['system', 'yan', ...agents].some(actor => actor === raw.actor)
      && (raw.agent === null || agents.some(agent => agent === raw.agent))
      && (raw.choice === null || isChoice(raw.choice)) && (raw.op_id === null || isText(raw.op_id)), '席位或模型记录不完整。')
    check(isObject(raw.native_session_map) && agents.every(agent =>
      (raw.native_session_map as Record<string, unknown>)[agent] === null), '离线会话映射无效。')
    for (const refs of [raw.refs, raw.handoff_refs]) {
      check(Array.isArray(refs) && refs.every(id => isText(id) && ids.has(id)), '引用的前序事件不存在。')
    }
    check(Array.isArray(raw.attachments), '缺少附件列表。')
    for (const file of raw.attachments) {
      check(isObject(file) && isText(file.id) && isText(file.name) && isText(file.text)
        && !attachments.has(file.id), '产物标识或正文无效。')
      attachments.add(file.id)
    }
    const e = raw as unknown as RelayEvent
    const original = events[0]
    const previous = events.at(-1)
    check(original ? e.kind !== 'original' : (e.kind === 'original' && e.actor === 'yan'
      && taskId === 'task-' + e.seq && e.plan && Object.hasOwn(plans, e.plan)), '任务须由唯一的 Yan 原文开始。')
    if (previous?.kind === 'receipt') check(e.kind === (stage === 2 ? 'complete' : 'handoff'), '已确认的回执缺少交接或终态。')
    if (decision === 'rejected') check(e.kind === 'abort', '拒绝后仍有派发。')
    if (e.kind === 'decision_required') {
      check(original.plan === 'decision' && stage === 1 && e.agent === 'claude' && e.actor === 'system'
        && !stopped && !decisionRequest, '用户决定请求不属于当前阶段。')
      decisionRequest = e.event_id
    } else if (e.kind === 'decision') {
      check(decisionRequest && !decision && !stopped && e.actor === 'yan' && e.refs.includes(decisionRequest),
        '缺少对应的 Yan 决定。')
      check(typeof e.approved === 'boolean', '缺少明确的决定结果。')
      decision = e.approved ? 'approved' : 'rejected'
    } else if (e.kind === 'blocked' || e.kind === 'interrupted') {
      check(e.actor === 'system', '停发来源无效。')
      stopped = true
    } else if (e.kind === 'resume') {
      check(e.actor === 'yan' && stopped, '没有对应的待核对记录。')
      const currentOp = taskId + '/' + agents[stage]
      check(!steps.has(currentOp + ':dispatch') || steps.has(currentOp + ':artifact'), '缺少原操作的执行证据，不能继续。')
      stopped = false
    }
    if (['dispatch', 'artifact', 'receipt', 'handoff', 'complete'].includes(e.kind)) {
      const agent = agents[stage]
      check(!stopped && (original.plan !== 'decision' || stage !== 1 || decision === 'approved'),
        '在待核对或等待用户决定期间推进了执行。')
      check(agent && e.agent === agent && e.op_id === taskId + '/' + agent && e.choice, '阶段、操作编号或手选组合不符。')
      const key = e.op_id + ':' + e.kind
      check(!steps.has(key), '同一操作重复派发、执行、收件或交接。')
      if (e.kind === 'dispatch') {
        check(e.actor === 'system', '派发来源无效。')
      } else {
        const intent = steps.get(e.op_id + ':dispatch')
        check(intent?.choice && sameChoice(intent.choice, e.choice), '产物与派发时的型号或档位不一致。')
        const artifact = steps.get(e.op_id + ':artifact')
        if (e.kind === 'artifact') {
          check(e.actor === agent && e.attachments.length > 0 && e.refs.includes(intent.event_id)
            && e.refs.includes(original.event_id), '产物缺少派发或原文依据。')
          if (stage > 0) {
            const upstream = taskId + '/' + agents[stage - 1]
            const handoff = steps.get(upstream + ':handoff')
            const input = steps.get(upstream + ':artifact')
            check(handoff && input && e.refs.includes(handoff.event_id) && e.refs.includes(input.event_id),
              '产物缺少上游交接或输入。')
          }
        } else if (e.kind === 'receipt') {
          check(e.actor === 'system' && artifact && e.refs.includes(artifact.event_id), '回执未关联执行产物。')
        } else {
          const receipt = steps.get(e.op_id + ':receipt')
          check(artifact && receipt && e.refs.includes(receipt.event_id) && e.handoff_refs.includes(artifact.event_id),
            '交接或验收缺少对应回执与产物。')
          if (e.kind === 'complete') {
            check(stage === 2 && e.actor === 'system', '三席回执未齐，无法完成。')
            closed = true
          } else {
            check(stage < 2 && e.actor === agent, '交接席位顺序无效。')
            stage++
          }
        }
      }
      steps.set(key, e)
    }
    if (e.kind === 'abort') closed = true
    ids.add(e.event_id)
    keys.add(e.idempotency_key)
    events.push(e)
  }
  check(events.at(-1)?.kind !== 'receipt' && (decision !== 'rejected' || closed), '任务的最后一次提交不完整。')
  return events
}

export async function encodeArchive(events: readonly RelayEvent[], taskId: string): Promise<string> {
  const rows = validateTask(taskId, events.filter(event => event.task_id === taskId))
  const body = rows.map(row => JSON.stringify(row) + '\n').join('')
  const header = { format, version: 1, task_id: taskId, first_seq: rows[0].seq,
    last_seq: rows[rows.length - 1].seq, event_count: rows.length, sha256: await digest(body) }
  return JSON.stringify(header) + '\n' + body
}

export async function decodeArchive(text: string): Promise<{ taskId: string; events: RelayEvent[] }> {
  const split = text.indexOf('\n')
  check(split > 0 && text.endsWith('\n'), '文件不完整。')
  const header: unknown = JSON.parse(text.slice(0, split))
  check(isObject(header) && header.format === format && header.version === 1 && isText(header.task_id), '归档头不受支持。')
  const body = text.slice(split + 1)
  check(header.sha256 === await digest(body), '正文 SHA-256 不匹配。')
  const rows: unknown[] = body.slice(0, -1).split('\n').map(line => JSON.parse(line))
  check(rows.length === header.event_count, '事件数量不符。')
  const events = validateTask(header.task_id, rows)
  check(header.first_seq === events[0].seq && header.last_seq === events.at(-1)?.seq, '事件范围不符。')
  return { taskId: header.task_id, events }
}

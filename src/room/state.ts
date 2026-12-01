import { actions, actorNames, agents, isOpen, scenarios } from './contract'
import type {
  Actor,
  Agent,
  Checkpoint,
  Command,
  Kind,
  Ref,
  RoomEvent,
  Scenario,
  Snapshot,
  Status,
  Task,
  WriteAction,
  WriteRequest,
} from './contract'

export interface Archive {
  readonly view: Snapshot
  readonly keys: readonly string[]
  readonly pausedFrom: Status | null
}

type DraftView = Omit<Snapshot, 'events' | 'checkpoints'> & { events: RoomEvent[]; checkpoints: Checkpoint[] }
const native = { neon: null, claude: null, codex: null } as const
const introduction: Record<Scenario, string> = {
  success: '请整理本轮草稿，交给 Claude 评阅，再请 Codex 核对。',
  hop_limit: '请连续交接，验证三跳后停下等我。',
  scope: '请把讨论结论写进交接文档。',
  approval: '请演示覆盖附件前的审批。',
  quota: '请检查当前席位的额度耗尽流程。',
  contention: '请模拟两名成员同时请求写入草稿。',
  recovery: '请模拟一次结果尚未返回的写入，供刷新后核对。',
  checkpoints: '请连续压缩两次，分别保留可导出的检查点。',
}

export function emptyArchive(): Archive {
  return {
    view: { version: 1, paused: false, task: null, events: [], checkpoints: [] },
    keys: [],
    pausedFrom: null,
  }
}

// All changes are assembled privately and committed to storage as one unit by the port.
class Transition {
  view: DraftView
  pausedFrom: Status | null
  private eventIndex = 0

  constructor(
    prior: Archive,
    private key: string
  ) {
    this.view = { ...prior.view, events: [...prior.view.events], checkpoints: [...prior.view.checkpoints] }
    this.pausedFrom = prior.pausedFrom
  }
  get task() {
    return this.view.task
  }
  get nextSeq() {
    return this.view.events.length + 1
  }

  patch(patch: Partial<Task>) {
    if (this.task) this.view = { ...this.view, task: { ...this.task, ...patch } }
  }

  event(
    actor: Actor,
    kind: Kind,
    text: string,
    refs?: { attachments?: Ref[]; handoff_refs?: Ref[] },
    taskId = this.task?.id ?? null
  ) {
    const seq = this.nextSeq
    this.view.events.push({
      event_id: 'evt-' + seq,
      seq,
      task_id: taskId,
      idempotency_key: this.key + '/' + ++this.eventIndex,
      actor,
      kind,
      text,
      attachments: refs?.attachments ?? [],
      handoff_refs: refs?.handoff_refs ?? [],
      native_session_map: native,
    })
  }

  start(agent: Agent, scenario: Scenario, text: string, scopes?: readonly WriteAction[]) {
    const id = 'task-' + this.nextSeq
    this.view = {
      ...this.view,
      task: {
        id,
        scenario,
        agent,
        writer: agent,
        status: 'running',
        scopes: [...new Set(scopes ?? ['draft' as const])],
        step: 0,
        hops: 0,
        exhausted: null,
        pending: null,
        unknown: null,
      },
    }
    this.event('yan', 'message', text)
    this.event(
      'system',
      'task',
      '已唤醒 ' + actorNames[agent] + '，授予本任务唯一写锁。Yan 发起任务不计接力跳数。'
    )
    this.event(
      agent,
      'message',
      scenario === 'success'
        ? '收到。我会整理这轮讨论，再交给下一位核对。'
        : '收到，开始「' + scenarios[scenario] + '」本地模拟。'
    )
  }
  close(status: 'completed' | 'aborted', text: string) {
    this.event('system', 'status', text)
    this.patch({ status, writer: null, pending: null, unknown: null })
    this.pausedFrom = null
  }
  handoff() {
    const task = this.task!
    const to = agents[(agents.indexOf(task.agent) + 1) % agents.length]!
    const ref = {
      id: 'ref-' + this.nextSeq,
      name: '接力说明.md',
      text: actorNames[task.agent] + '已整理上文，请' + actorNames[to] + '复核。',
    }
    this.event(
      task.agent,
      'handoff',
      '@' +
        actorNames[to] +
        '，' +
        (task.hops === 0 ? '请评阅本轮草稿，核对尚待确认的问题。' : '请根据交接说明核对此轮结论。'),
      { handoff_refs: [ref] }
    )
    this.patch({ agent: to, hops: task.hops + 1, step: task.step + 1 })
    this.event(
      to,
      'message',
      to === 'codex' ? '已核对草稿和交接说明，结论一致。' : '已收到上文和交接说明，我来复核。'
    )
    if (this.task!.hops === 3) {
      this.patch({ status: 'hop_limit' })
      this.event('system', 'blocked', '已用满 3 次 agent 接力；下一跳已拦截，等待 Yan。')
    }
  }

  finishWrite(request: WriteRequest) {
    const ref = {
      id: 'ref-' + this.nextSeq,
      name: request.action === 'handoff' ? '交接记录.md' : '房间草稿.md',
      text: '本地模拟内容，由 ' + actorNames[request.actor] + ' 提交。',
    }
    this.event(
      request.actor,
      'write',
      '已完成模拟操作：' + actions[request.action] + '。',
      request.action === 'handoff' ? { handoff_refs: [ref] } : { attachments: [ref] }
    )
    if (this.task?.scenario === 'contention' && request.actor === 'claude' && request.action === 'draft')
      this.patch({ step: 2 })
  }

  executeApproved(request: WriteRequest) {
    if (this.task?.scenario === 'recovery' && this.task.step === 1 && request.action === 'draft') {
      this.patch({ unknown: request })
      this.event(request.actor, 'tool', '已提交模拟写入，结果尚未返回。现在刷新页面可核对恢复行为。')
    } else this.finishWrite(request)
  }

  write(request: WriteRequest) {
    const task = this.task
    if (this.view.paused || !isOpen(task) || task.status !== 'running' || task.unknown) {
      this.event('system', 'blocked', '写入被拦截：当前没有可以安全写入的运行任务。')
      return
    }
    if (task.writer !== request.actor) {
      this.event(
        'system',
        'blocked',
        actorNames[request.actor] +
          ' 的「' +
          actions[request.action] +
          '」已拦截。写锁由 ' +
          actorNames[task.writer!] +
          ' 持有。'
      )
      return
    }
    const risky = request.action === 'replace'
    if (risky || !task.scopes.includes(request.action)) {
      this.patch({ status: 'awaiting_approval', pending: request })
      this.event(
        'system',
        'approval',
        actorNames[request.actor] +
          ' 请求「' +
          actions[request.action] +
          '」。' +
          (risky ? '此为高危覆盖操作，须逐次批准。' : '超出本任务批准范围，等待 Yan 审批。')
      )
      return
    }
    this.executeApproved(request)
  }

  checkpoint() {
    const events = this.view.events
    if (!events.length) return
    const to = events[events.length - 1]!.seq
    const handoffs = events.flatMap((e) => e.handoff_refs)
    const messages = events.filter((e) => e.kind === 'message')
    const recent = [...events].reverse()
    const instruction = recent.find((e) => e.actor === 'yan' && e.kind === 'message')
    const outcome = recent.find((e) => ['write', 'blocked', 'status', 'approval', 'handoff'].includes(e.kind))
    const cp: Checkpoint = {
      id: 'cp-' + String(this.view.checkpoints.length + 1).padStart(3, '0'),
      from_seq: 1,
      to_seq: to,
      summary:
        '归档 ' +
        events.length +
        ' 条事件、' +
        messages.length +
        ' 条发言和 ' +
        handoffs.length +
        ' 份交接引用。' +
        (instruction ? 'Yan 最近的要求：' + instruction.text.slice(0, 100) + '。' : '') +
        (outcome ? '最近进展：' + outcome.text.slice(0, 100) : ''),
      handoff_refs: handoffs,
      native_session_map: native,
    }
    this.view.checkpoints.push(cp)
    this.event('system', 'checkpoint', cp.id + ' 已归档原文 #' + cp.from_seq + '–#' + cp.to_seq + '。')
  }

  step() {
    const t = this.task
    if (!t || t.status !== 'running' || this.view.paused) return
    if (t.unknown) {
      this.finishWrite(t.unknown)
      this.patch({ unknown: null })
      this.close('completed', '模拟写入结果已返回，任务已完成。')
      return
    }
    switch (t.scenario) {
      case 'success':
      case 'hop_limit':
        if (t.scenario === 'success' && t.hops >= 2) this.close('completed', '三席核对完成，写锁已释放。')
        else this.handoff()
        break
      case 'scope':
      case 'approval':
      case 'recovery':
        if (t.step === 0) {
          this.patch({ step: 1 })
          this.write({
            actor: t.agent,
            action: t.scenario === 'scope' ? 'handoff' : t.scenario === 'approval' ? 'replace' : 'draft',
          })
        } else this.close('completed', '本轮模拟流程已结束。')
        break
      case 'quota':
        this.patch({ status: 'quota_exhausted', exhausted: t.agent })
        this.event('system', 'status', actorNames[t.agent] + ' 的模拟额度已耗尽，已停止派发。')
        break
      case 'contention':
        if (t.step === 0) {
          this.patch({ step: 1 })
          this.write({ actor: 'claude', action: 'draft' })
        } else if (t.step === 1 && t.writer === 'claude') this.write({ actor: 'claude', action: 'draft' })
        else if (t.step === 2) this.close('completed', '写锁移交后的写入已确认。')
        break
      case 'checkpoints':
        this.checkpoint()
        this.patch({ step: t.step + 1 })
        if (t.step === 1) this.close('completed', '两次压缩已独立归档。')
        break
    }
  }

  command(command: Command) {
    const t = this.task
    switch (command.type) {
      case 'send':
      case 'play': {
        const text = command.type === 'send' ? command.text : '@Neon ' + introduction[command.scenario]
        if (!text.trim()) return
        const target = text
          .match(/(?<![A-Za-z0-9._%+-])@(neon|claude|codex)(?![A-Za-z0-9_.-])/i)?.[1]
          ?.toLowerCase() as Agent | undefined
        if (!target || this.view.paused || isOpen(t)) {
          this.event('yan', 'message', text, undefined, isOpen(t) ? t.id : null)
          if (target)
            this.event(
              'system',
              'blocked',
              this.view.paused ? '房间已暂停，恢复后可启动任务。' : '当前任务仍占用房间，新的唤醒请求已拦截。'
            )
        } else
          this.start(target, command.type === 'play' ? command.scenario : 'success', text, command.scopes)
        break
      }
      case 'pause':
        if (this.view.paused) return
        this.pausedFrom = isOpen(t) ? t.status : null
        this.view = { ...this.view, paused: true }
        if (isOpen(t)) this.patch({ status: 'paused' })
        this.event('yan', 'status', '已暂停整个房间。')
        break
      case 'resume':
        if (this.view.paused) {
          this.view = { ...this.view, paused: false }
          if (t?.status === 'paused') this.patch({ status: this.pausedFrom ?? 'running' })
          this.pausedFrom = null
          this.event('yan', 'status', '已解除全局暂停。')
        } else if (t?.status === 'hop_limit') {
          this.event('yan', 'status', '已核对三跳接力结果，结束本轮。')
          this.close('completed', '接力核对完成，写锁已释放。')
        }
        break
      case 'step':
        this.step()
        break
      case 'abort':
        if (isOpen(t)) this.close('aborted', 'Yan 已中止任务，写锁已释放。')
        break
      case 'transfer':
        if (t?.status !== 'running' || t.unknown) {
          this.event('system', 'blocked', '暂时不能移交写锁，须先核对当前任务。')
        } else if (t.writer !== command.to) {
          this.event('yan', 'handoff', '已将唯一写锁显式移交给 ' + actorNames[command.to] + '。')
          this.patch({ writer: command.to })
        }
        break
      case 'write':
        this.write({ actor: command.actor, action: command.action })
        break
      case 'decide':
        if (this.view.paused || t?.status !== 'awaiting_approval' || !t.pending) return
        this.event(
          'yan',
          'approval',
          (command.approve ? '已批准' : '已拒绝') + '「' + actions[t.pending.action] + '」。'
        )
        if (!command.approve) this.close('aborted', '请求被拒绝，已中止任务。')
        else {
          const scopes =
            t.pending.action === 'replace' || t.scopes.includes(t.pending.action)
              ? t.scopes
              : [...t.scopes, t.pending.action]
          this.patch({ status: 'running', pending: null, scopes })
          this.executeApproved(t.pending)
        }
        break
      case 'review':
        if (this.view.paused || t?.status !== 'interrupted_needs_review') return
        this.event('yan', 'status', command.continue ? '已核对现场，确认继续。' : '已核对现场，确认中止。')
        if (!command.continue) this.close('aborted', '已中止中断任务。')
        else {
          if (t.unknown) this.event('system', 'status', '已跳过结果未知的写入，不补写、不重放。')
          this.patch({ status: t.pending ? 'awaiting_approval' : 'running', unknown: null })
        }
        break
      case 'checkpoint':
        this.checkpoint()
        break
    }
  }
}

export function reduceCommand(prior: Archive, command: Command, key: string, receipt?: string): Archive {
  const change = new Transition(prior, key)
  change.command(command)
  if (change.view.events.length === prior.view.events.length && !receipt) return prior
  return {
    view: change.view,
    pausedFrom: change.pausedFrom,
    keys: receipt ? [...prior.keys, receipt] : prior.keys,
  }
}

export function interrupt(prior: Archive): Archive {
  const t = prior.view.task
  const mustReview =
    t &&
    t.status !== 'interrupted_needs_review' &&
    (t.status === 'running' || t.status === 'awaiting_approval' || t.pending || t.unknown)
  if (!mustReview) return prior
  const change = new Transition(prior, 'recovery/' + (prior.view.events.length + 1))
  change.pausedFrom = null
  change.patch({ status: 'interrupted_needs_review' })
  change.event('system', 'status', '刷新恢复完成，已保留历史和写锁。等待 Yan 核对后继续或中止。')
  return { ...prior, view: change.view, pausedFrom: null }
}

export function canAutoStep(view: Snapshot): boolean {
  const t = view.task
  if (view.paused || t?.status !== 'running' || t.unknown) return false
  return !(t.scenario === 'contention' && t.step === 1 && t.writer !== 'claude')
}

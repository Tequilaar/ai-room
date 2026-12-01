import { useState } from 'react'
import { actions, actorNames, agents, isOpen, scenarios } from '../room/contract'
import type { Agent, Command, Kind, RoomEvent, Snapshot, Status, Task, WriteAction } from '../room/contract'
import { Avatar, Icon } from './visuals'
import type { IconName } from './visuals'

export const statusNames: Record<Status, string> = {
  running: '运行中',
  paused: '已暂停',
  awaiting_approval: '等待审批',
  interrupted_needs_review: '待核对',
  quota_exhausted: '额度耗尽',
  hop_limit: '达到跳数上限',
  completed: '已完成',
  aborted: '已中止',
}
const kindNames: Record<Kind, string> = {
  message: '消息',
  task: '任务',
  handoff: '交接',
  tool: '工具',
  approval: '审批',
  write: '写入',
  blocked: '拦截',
  status: '状态',
  checkpoint: '压缩',
}
type Send = (c: Command) => void

export function EventRow({
  event,
  selected,
  inspect,
}: {
  event: RoomEvent
  selected: boolean
  inspect: () => void
}) {
  const technical = event.kind === 'tool' || event.kind === 'write'
  return (
    <article
      className={'event-row' + (selected ? ' selected' : '')}
      data-seq={event.seq}
      data-actor={event.actor}
      data-kind={event.kind}
    >
      <Avatar actor={event.actor} />
      <div className="event-content">
        <div className="event-byline flex items-center">
          <strong>{actorNames[event.actor]}</strong>
          <span className={'event-tag tag-' + event.kind}>{kindNames[event.kind]}</span>
          <button className="seq" onClick={inspect} aria-label={'查看原文 #' + event.seq}>
            #{String(event.seq).padStart(3, '0')} <Icon name="inspect" size={12} />
          </button>
        </div>
        {technical ? (
          <details className="tool-block">
            <summary>
              <Icon name="terminal" size={15} />
              {event.kind === 'write' ? '写入记录' : '工具记录'}
              <Icon name="chevron" size={13} />
            </summary>
            <p data-event-text>{event.text}</p>
          </details>
        ) : (
          <p className="event-text" data-event-text>
            {event.text}
          </p>
        )}
        {event.handoff_refs.length + event.attachments.length > 0 && (
          <button className="ref-link" onClick={inspect}>
            <Icon name="attach" size={13} />
            {event.handoff_refs.length + event.attachments.length} 份引用
          </button>
        )}
      </div>
    </article>
  )
}

export function TaskActions({ task, paused, send }: { task: Task; paused: boolean; send: Send }) {
  const others = agents.filter((a) => a !== task.writer)
  const [picked, setPicked] = useState<Agent>('claude')
  const target = others.includes(picked) ? picked : others[0]!
  const [requester, setRequester] = useState<Agent>('claude')
  const [writeAction, setWriteAction] = useState<WriteAction>('draft')
  const running = task.status === 'running'
  const warning =
    task.status === 'awaiting_approval' ||
    task.status === 'interrupted_needs_review' ||
    task.status === 'quota_exhausted' ||
    task.status === 'hop_limit' ||
    !!task.unknown
  let detail = ''
  if (task.status === 'awaiting_approval' && task.pending)
    detail =
      actorNames[task.pending.actor] +
      ' 请求' +
      actions[task.pending.action] +
      '。' +
      (task.pending.action === 'replace'
        ? '本次高危覆盖须单独批准。'
        : '批准后，该动作将加入本任务的权限范围。')
  if (task.status === 'interrupted_needs_review')
    detail = task.unknown
      ? '上次写入的结果未知。请先核对原文，确认后跳过未知写入并继续，或中止任务。'
      : '历史与写锁已恢复。请核对最后一条事件，再决定是否继续。'
  if (task.status === 'quota_exhausted')
    detail = actorNames[task.exhausted ?? task.agent] + ' 的模拟额度已耗尽，任务已停下。'
  if (task.status === 'hop_limit') detail = '自动接力已达 3 跳。请核对接力记录并决定下一步。'
  if (running && task.unknown) detail = '写请求已发出，结果未知。刷新页面可以验证待核对恢复。'
  if (task.status === 'paused') detail = '自动推进已暂停。'
  if (task.status === 'interrupted_needs_review' && paused) detail += ' 请先在顶栏解除全局暂停。'
  if (task.scenario === 'contention' && running && !task.unknown)
    detail = '可尝试其他席位写入，或将写锁移交后再写入。'
  return (
    <section className={'task-actions' + (warning ? ' warning' : '')} aria-label="任务操作">
      <div className="control-title">
        <span className="control-symbol">
          <Icon name={warning ? 'shield' : running ? 'play' : 'pause'} size={15} />
        </span>
        <strong>{statusNames[task.status]}</strong>
        <span className="control-scenario">{scenarios[task.scenario]}</span>
      </div>
      {detail && <p>{detail}</p>}
      <div className="control-buttons flex flex-wrap">
        {running && !task.unknown && (
          <button className="small-btn" onClick={() => send({ type: 'step' })}>
            推进一步 <Icon name="right" size={13} />
          </button>
        )}
        {running && task.unknown && (
          <button className="small-btn affirmative" onClick={() => window.location.reload()}>
            刷新页面
          </button>
        )}
        {task.status === 'paused' && (
          <button className="small-btn affirmative" onClick={() => send({ type: 'resume' })}>
            继续任务
          </button>
        )}
        {task.status === 'awaiting_approval' && (
          <>
            <button className="small-btn affirmative" onClick={() => send({ type: 'decide', approve: true })}>
              批准此次操作
            </button>
            <button className="small-btn" onClick={() => send({ type: 'decide', approve: false })}>
              拒绝并中止
            </button>
          </>
        )}
        {task.status === 'interrupted_needs_review' && (
          <button
            className="small-btn affirmative"
            disabled={paused}
            onClick={() => send({ type: 'review', continue: true })}
          >
            已核对，继续
          </button>
        )}
        {task.status === 'hop_limit' && (
          <button className="small-btn affirmative" onClick={() => send({ type: 'resume' })}>
            核对并结束
          </button>
        )}
        {isOpen(task) && task.status !== 'awaiting_approval' && (
          <button
            disabled={task.status === 'interrupted_needs_review' && paused}
            className="small-btn light"
            onClick={() =>
              task.status === 'interrupted_needs_review'
                ? send({ type: 'review', continue: false })
                : send({ type: 'abort' })
            }
          >
            中止任务
          </button>
        )}
      </div>
      {running && task.scenario === 'contention' && !task.unknown && (
        <div className="lock-actions">
          <Icon name="lock" size={14} />
          <select aria-label="移交席位" value={target} onChange={(e) => setPicked(e.target.value as Agent)}>
            {others.map((a) => (
              <option key={a} value={a}>
                {actorNames[a]}
              </option>
            ))}
          </select>
          <button className="small-btn" onClick={() => send({ type: 'transfer', to: target })}>
            移交给 {actorNames[target]}
          </button>
          <select
            aria-label="写入席位"
            value={requester}
            onChange={(e) => setRequester(e.target.value as Agent)}
          >
            {agents.map((a) => (
              <option key={a} value={a}>
                {actorNames[a]}
              </option>
            ))}
          </select>
          <select
            aria-label="写入动作"
            value={writeAction}
            onChange={(e) => setWriteAction(e.target.value as WriteAction)}
          >
            {Object.entries(actions).map(([v, n]) => (
              <option key={v} value={v}>
                {n}
              </option>
            ))}
          </select>
          <button
            className="small-btn"
            onClick={() => send({ type: 'write', actor: requester, action: writeAction })}
          >
            模拟写入
          </button>
        </div>
      )}
    </section>
  )
}

export type InspectTab = 'text' | 'attachments' | 'handoff_refs'
const inspectTabs: readonly [InspectTab, string][] = [
  ['text', '原文'],
  ['attachments', '附件'],
  ['handoff_refs', '交接'],
]
export function Inspector({
  room,
  event,
  tab,
  setTab,
  send,
  download,
  close,
}: {
  room: Snapshot
  event?: RoomEvent
  tab: InspectTab
  setTab: (t: InspectTab) => void
  send: Send
  download: (id: string) => void
  close: () => void
}) {
  const task = room.task
  const metrics: [IconName, string, string][] = [
    ['play', '任务状态', room.paused ? '已暂停' : task ? statusNames[task.status] : '空闲'],
    ['lock', '当前写锁', task?.writer ? actorNames[task.writer] : '未持有'],
    ['handoff', 'Agent 跳数', (task?.hops ?? 0) + ' / 3'],
  ]
  const refs = tab === 'text' ? [] : (event?.[tab] ?? [])
  return (
    <>
      <div className="panel-title">
        <span>
          <Icon name="inspect" size={18} />
          <strong>检视器</strong>
        </span>
        <button aria-label="关闭检视器" onClick={close} className="icon-btn mobile-close">
          <Icon name="close" />
        </button>
      </div>
      <div className="inspector-body">
        <section>
          <div className="section-title">
            <h3>任务概览</h3>
            <span className="section-glyph">
              <Icon name="cpu" size={15} />
            </span>
          </div>
          <div
            className="metrics"
            data-testid="room-status"
            data-status={task?.status ?? 'idle'}
            data-writer={task?.writer ?? ''}
            data-hops={task?.hops ?? 0}
          >
            {metrics.map(([icon, label, value]) => (
              <div className="metric" key={label}>
                <span>
                  <Icon name={icon} size={14} />
                  {label}
                </span>
                <b>{value}</b>
              </div>
            ))}
          </div>
          {task && (
            <details className="scope-detail">
              <summary>
                任务权限范围
                <Icon name="chevron" size={13} />
              </summary>
              <p>{task.scopes.map((a) => actions[a]).join('、') || '尚未批准任何写入'}</p>
              <small>{task.id}</small>
            </details>
          )}
        </section>
        <section>
          <div className="section-title">
            <h3>事件检视</h3>
            <span className="mono">{event ? '#' + String(event.seq).padStart(3, '0') : '—'}</span>
          </div>
          <div className="segmented" role="group" aria-label="检视内容">
            {inspectTabs.map(([key, label]) => (
              <button key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>
                {label}
              </button>
            ))}
          </div>
          {event ? (
            <div className="inspection-content">
              {tab === 'text' ? (
                <>
                  <div className="inspected-author">
                    <Avatar actor={event.actor} small />
                    <strong>{actorNames[event.actor]}</strong>
                    <span>{kindNames[event.kind]}</span>
                  </div>
                  <p>{event.text}</p>
                  <details className="raw-details">
                    <summary>
                      事件字段
                      <Icon name="chevron" size={13} />
                    </summary>
                    <pre>{JSON.stringify(event, null, 2)}</pre>
                  </details>
                </>
              ) : refs.length ? (
                refs.map((r) => (
                  <details className="document-ref" key={r.id}>
                    <summary>
                      <Icon name="doc" size={14} />
                      {r.name}
                    </summary>
                    <p>{r.text}</p>
                  </details>
                ))
              ) : (
                <p className="no-refs">此事件没有{tab === 'attachments' ? '附件' : '交接文档'}引用。</p>
              )}
            </div>
          ) : (
            <div className="null-inspect">
              <Icon name="doc" size={24} />
              <span>尚无事件</span>
              <p>发送消息后，可在这里查看原文和引用。</p>
            </div>
          )}
        </section>
        <section className="checkpoint-section">
          <div className="section-title">
            <h3>Checkpoints</h3>
            <span className="count">{room.checkpoints.length}</span>
          </div>
          <p className="section-hint">按次保存摘要与原文区间，独立导出 JSONL。</p>
          <button
            className="capture"
            onClick={() => send({ type: 'checkpoint' })}
            disabled={!room.events.length}
          >
            <Icon name="plus" size={15} />
            创建 Checkpoint
          </button>
          {[...room.checkpoints].reverse().map((c) => (
            <div className="checkpoint" data-checkpoint={c.id} key={c.id}>
              <details>
                <summary>
                  <Icon name="stack" size={15} />
                  <strong>{c.id}</strong>
                </summary>
                <p>{c.summary}</p>
              </details>
              <div className="checkpoint-meta">
                <span>
                  #{c.from_seq} – #{c.to_seq}
                </span>
                <button aria-label={'导出 ' + c.id} onClick={() => download(c.id)}>
                  <Icon name="download" size={13} /> JSONL
                </button>
              </div>
            </div>
          ))}
        </section>
      </div>
    </>
  )
}

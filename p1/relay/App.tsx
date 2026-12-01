import { useRef, useState, useSyncExternalStore } from 'react'
import type { ChangeEvent, FormEvent } from 'react'
import { Avatar, BrandMark, Icon } from '../../src/ui/visuals'
import { agents, agentNames, catalog, choiceLabel, plans, sample, scenarioNames, statusNames } from './contract'
import type { Actor, Agent, Command, Kind, Plan, Port, RelayEvent, Scenario, Snapshot, Task } from './contract'
import { decodeArchive, encodeArchive } from './archive'
import './relay.css'

const roles: Record<Agent, string> = { neon: '整理需求', claude: '执行', codex: '验收' }
const titles: Record<Kind, string> = {
  selection: '手动选择', condition: '模拟条件', original: '任务原文', dispatch: '派发', artifact: '产物已保存',
  receipt: '收到回执', handoff: '交接', decision_required: '请求决定', decision: 'Yan 的决定',
  blocked: '派发停止', interrupted: '中断', resume: '核对并继续', complete: '验收完成', abort: '任务中止',
}
const actorLabel = (actor: Actor) => actor === 'system' ? '系统' : actor === 'yan' ? 'Yan' : agentNames[actor]
const closed = (task: Task | null) => !task || task.status === 'completed' || task.status === 'aborted'

function SeatCard({ agent, state, dispatch }: { agent: Agent; state: Snapshot; dispatch: Port['dispatch'] }) {
  const selected = state.selections[agent]
  const choices = catalog[agent]
  const listed = selected && choices.some(c => c.id === selected.id && c.model === selected.model && c.tier === selected.tier)
  const value = selected ? (listed ? selected.id : 'retired:' + selected.id) : ''
  return <section className="seat-card" aria-label={agentNames[agent] + ' 席位'}>
    <div className="seat-head"><Avatar actor={agent} /><div className="seat-text">
      <b>{agent === 'neon' ? '基米氖 / Neon' : agentNames[agent]}</b><small>{roles[agent]}</small>
    </div></div>
    <label className="field"><span>下次派发的模型与档位</span>
      <select aria-label={agentNames[agent] + ' 模型与档位'} value={value}
        onChange={e => dispatch({ type: 'select', agent, choiceId: e.currentTarget.value })}>
        <option value="" disabled>请选择模型与档位</option>
        {selected && !listed && <option value={value} disabled>{choiceLabel(selected)}（不可用）</option>}
        {choices.map(c => <option value={c.id} key={c.id}>{choiceLabel(c)}</option>)}
      </select>
    </label>
    <label className="field"><span>模拟可用性</span>
      <select aria-label={agentNames[agent] + ' 可用性'} value={state.scenarios[agent]}
        onChange={e => dispatch({ type: 'condition', agent, scenario: e.currentTarget.value as Scenario })}>
        {(Object.keys(scenarioNames) as Scenario[]).map(id => <option value={id} key={id}>{scenarioNames[id]}</option>)}
      </select>
    </label>
  </section>
}

function Trace({ events, viewId }: { events: readonly RelayEvent[]; viewId: string }) {
  const ids = new Set(events.flatMap(e => [e.event_id, ...e.attachments.map(a => a.id)]))
  const anchor = (id: string) => viewId + '-' + id
  const link = (id: string) => ids.has(id) ? <a className="ref" key={id} href={'#' + anchor(id)}>{id}</a> :
    <span className="mono" key={id}>{id}</span>
  return <ol className="event-list" aria-label="任务事件记录">
    {events.map(e => <li id={anchor(e.event_id)} key={e.event_id} className="event"
      data-event-id={e.event_id} data-seq={e.seq} data-task-id={e.task_id} data-actor={e.actor} data-kind={e.kind}
      data-op-id={e.op_id ?? ''} data-agent={e.agent ?? ''} data-model={e.choice?.model ?? ''} data-tier={e.choice?.tier ?? ''}>
      <div className="event-head">
        <span className="event-seq">#{e.seq}</span><b>{titles[e.kind]}</b>
        <span>{actorLabel(e.actor)}</span>
        {e.choice && <span className="tag">{choiceLabel(e.choice)}</span>}
      </div>
      <p>{e.text}</p>
      {e.attachments.length > 0 && <div className="docs">
        {e.attachments.map(a => <div key={a.id} className="doc" id={anchor(a.id)} data-attachment-id={a.id}>
          <strong className="inline"><Icon name="doc" size={14} />{a.name}</strong>
          <pre>{a.text}</pre><small className="mono">{a.id}</small>
        </div>)}
      </div>}
      <div className="meta"><span className="mono">{e.event_id}</span>
        {e.op_id && <span className="mono">操作 {e.op_id}</span>}
      </div>
      {e.refs.length > 0 && <div className="meta">依据 {e.refs.map(link)}</div>}
      {e.handoff_refs.length > 0 && <div className="meta">交接引用 {e.handoff_refs.map(link)}</div>}
    </li>)}
  </ol>
}

function Progress({ task, events, dispatch, seq }: {
  task: Task; events: readonly RelayEvent[]; dispatch: Port['dispatch']; seq: number
}) {
  const complete = task.status === 'completed'
  const terminal = closed(task)
  const inFlight = ['ready', 'dispatched', 'executed'].includes(task.status)
  const [lastAck, setLastAck] = useState('')
  const taskEvents = events.filter(e => e.task_id === task.id)
  const ack = taskEvents.filter(e => e.kind === 'receipt' && e.op_id).at(-1)
  const activeIntent = task.opId && taskEvents.find(e => e.kind === 'dispatch' && e.op_id === task.opId)
  const action = (type: 'disconnect' | 'resume' | 'abort' | 'approve' | 'reject') =>
    dispatch({ type, taskId: task.id, expectSeq: seq })
  return <section className="panel" aria-label="接力进度">
    <div className="task-header">
      <div><h2>{complete ? '三席已完成接力' : '当前任务'}</h2><small className="mono">{task.id}</small></div>
      <span className="pill" data-testid="task-status" data-status={task.status} data-task-id={task.id}
        data-agent={task.agent} role="status">{statusNames[task.status]}</span>
    </div>
    <div className="stage-track" aria-label="三席进度">
      {agents.map(a => {
        const done = taskEvents.some(e => e.kind === 'receipt' && e.agent === a)
        const intent = taskEvents.find(e => e.kind === 'dispatch' && e.agent === a)
        const current = !terminal && task.agent === a
        return <div key={a} className={'stage ' + (done ? 'done' : current ? 'current' : '')}>
          <b>{agentNames[a]} · {roles[a]}</b><small>{done ? '回执已记录' : current ? statusNames[task.status] : '待接力'}</small>
          {intent?.choice && <small>{choiceLabel(intent.choice)}</small>}
        </div>
      })}
    </div>
    {!terminal && activeIntent && activeIntent.choice && <p className="pinned" data-testid="pinned-selection">
      <Icon name="lock" size={14} />本次派发已锁定 {agentNames[task.agent]} · {choiceLabel(activeIntent.choice)}
    </p>}
    {!inFlight && !terminal && <div className="notice" role="status">
      <b>{agentNames[task.agent]} · {statusNames[task.status]}</b>
      {task.reason && <p>{task.reason}</p>}
      {task.status === 'interrupted_needs_review' && task.opId && !task.canResume &&
        <p>缺少确认执行结果的证据。可保留现场或中止此任务。</p>}
      <div className="actions">
        {task.status === 'awaiting_decision' ? <>
          <button className="action primary" onClick={() => action('approve')}>批准执行</button>
          <button className="action warn" onClick={() => action('reject')}>拒绝并中止</button>
        </> : <>
          {task.canResume &&
            <button className="action primary" onClick={() => action('resume')}>核对后继续</button>}
          <button className="action warn" onClick={() => action('abort')}>中止任务</button>
        </>}
      </div>
    </div>}
    <div className="actions">
      {inFlight && <button className="action" onClick={() => action('disconnect')}><Icon name="pause" size={14} />模拟断线</button>}
      {ack?.op_id && <button className="action" onClick={() => {
        if (!dispatch({ type: 'ack', taskId: task.id, opId: ack.op_id! })) setLastAck(ack.op_id!)
      }}>模拟重复回执</button>}
      {lastAck && <small className="muted" role="status">已忽略重复回执 · {lastAck}</small>}
    </div>
  </section>
}

export default function App({ port }: { port: Port }) {
  const state = useSyncExternalStore(port.subscribe, port.export, port.export)
  const [draft, setDraft] = useState(sample)
  const [plan, setPlan] = useState<Plan>('normal')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [archive, setArchive] = useState<Awaited<ReturnType<typeof decodeArchive>> | null>(null)
  const [readingArchive, setReadingArchive] = useState(false)
  const [archiveMessage, setArchiveMessage] = useState('')
  const importVersion = useRef(0)
  const task = state.task
  const seq = state.events.at(-1)?.seq ?? 0
  const originals = state.events.filter(e => e.kind === 'original' && e.task_id)
  const viewId = selectedId ?? task?.id ?? originals.at(-1)?.task_id
  const historical = selectedId !== null && selectedId !== task?.id
  const readOnly = archive !== null || readingArchive || historical
  const currentEvents = state.events.filter(e => e.task_id === viewId && viewId !== null)

  function start(e: FormEvent) {
    e.preventDefault()
    if (readOnly || !closed(task) || !draft.trim()) return
    if (port.dispatch({ type: 'start', plan, text: draft, expectSeq: seq })) {
      setSelectedId(null)
      setArchive(null)
      importVersion.current++
      setArchiveMessage('')
    }
  }
  function selectTask(id: string | null) {
    importVersion.current++
    setSelectedId(id)
    setArchive(null)
    setReadingArchive(false)
    setArchiveMessage('')
  }
  async function saveArchive() {
    if (!viewId) return
    try {
      const jsonl = await encodeArchive(state.events, viewId)
      const url = URL.createObjectURL(new Blob([jsonl], { type: 'application/x-ndjson' }))
      const download = document.createElement('a')
      download.href = url
      download.download = 'ai-room-' + viewId + '.jsonl'
      document.body.append(download)
      download.click()
      download.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      setArchiveMessage('已导出 ' + viewId + ' 的 JSONL 归档。')
    } catch (error) {
      setArchiveMessage(error instanceof Error ? error.message : '归档导出失败。')
    }
  }
  async function openArchive(e: ChangeEvent<HTMLInputElement>) {
    const file = e.currentTarget.files?.[0]
    e.currentTarget.value = ''
    if (!file) return
    const version = ++importVersion.current
    setArchive(null)
    setReadingArchive(true)
    setArchiveMessage('')
    try {
      const decoded = await decodeArchive(await file.text())
      if (importVersion.current === version) setArchive(decoded)
    } catch (error) {
      if (importVersion.current === version) setArchiveMessage(error instanceof Error ? error.message : '归档无法读取。')
    } finally {
      if (importVersion.current === version) setReadingArchive(false)
    }
  }
  const command: (c: Command) => boolean = port.dispatch
  return <div className="relay">
    <aside className="rail">
      <div className="traffic" aria-hidden="true"><i /><i /><i /></div>
      <div className="wordmark"><BrandMark />AI Room</div>
      {!readOnly && <section className="roster">
        <h2 className="rail-label">本次会话的席位</h2>
        {agents.map(a => <div key={a} className="seat-row"><Avatar actor={a} /><div className="seat-text">
          <strong>{agentNames[a]}</strong><small>{state.selections[a] ? choiceLabel(state.selections[a]!) : '尚未选择模型'}</small>
        </div></div>)}
      </section>}
      <section className="rail-history">
        <h2 className="rail-label">任务记录</h2>
        {originals.length === 0 ? <small className="rail-empty">暂无任务</small> : <nav className="history-list" aria-label="任务记录">
          {[...originals].reverse().map(e => <button key={e.task_id} aria-label={'查看任务 ' + e.task_id}
            aria-pressed={!archive && viewId === e.task_id} onClick={() => selectTask(e.task_id!)}>
            <span>{e.text}</span><small>{e.task_id}</small>
          </button>)}
        </nav>}
      </section>
      <div className="rail-foot inline"><Avatar actor="yan" /><div className="seat-text"><strong>Yan</strong><small>本地会话</small></div></div>
    </aside>
    <main className="work">
      <header className="topbar"><span className="inline"><Icon name="room" size={16} />AI Room / 群聊</span>
        <span className="pill"><i aria-hidden="true" />仅离线模拟</span></header>
      <div className="canvas">
        <div className="title-row"><div>
          <h1>{readOnly ? (historical && !archive && !readingArchive ? '历史任务' : '任务归档') : '三席接力'}</h1>
          <p>{readOnly ? '只读查看原文、产物与交接记录。' : '基米氖整理需求，Claude 执行，Codex 验收。'}</p>
        </div></div>
        {!readOnly && <div className="settings-grid" aria-label="席位设置">
          {agents.map(agent => <SeatCard key={agent} agent={agent} state={state} dispatch={command} />)}
        </div>}
        {!readOnly && closed(task) && <form className="panel composer" onSubmit={start} aria-label="创建离线任务">
          <h2 className="section-title">发起任务</h2>
          <label className="field"><span>模拟任务原文</span>
            <textarea aria-label="模拟任务原文" rows={2} value={draft} onChange={e => setDraft(e.currentTarget.value)} />
          </label>
          <div className="form-foot">
            <label className="field"><span>接力剧本</span>
              <select aria-label="接力剧本" value={plan} onChange={e => setPlan(e.currentTarget.value as Plan)}>
                {(Object.keys(plans) as Plan[]).map(p => <option key={p} value={p}>{plans[p]}</option>)}
              </select>
            </label>
            <button className="action primary" disabled={!draft.trim()} type="submit"><Icon name="play" size={14} />开始三席接力</button>
          </div>
        </form>}
        {!readOnly && task && <Progress key={task.id} task={task} events={state.events} dispatch={command} seq={seq} />}
        <section className="panel record" aria-label="任务追溯">
          <div className="card-head"><div><h2>{archive ? '归档只读查看' : '任务追溯'}</h2>
            <small className="mono">{archive?.taskId ?? viewId ?? ''}</small></div>
            <div className="actions">
              {!archive && !readingArchive && viewId && <button className="action" onClick={saveArchive}><Icon name="download" size={14} />导出任务归档</button>}
              <label className="archive-choice"><Icon name="doc" size={14} />打开任务归档
                <input type="file" accept=".jsonl,application/x-ndjson" aria-label="打开任务归档" onChange={openArchive} />
              </label>
              {(archive || readingArchive) && <button className="action" onClick={() => selectTask(selectedId)}>关闭归档</button>}
              {historical && !archive && !readingArchive && <button className="action" onClick={() => selectTask(null)}>返回当前房间</button>}
            </div>
          </div>
          {archiveMessage && <p role="status" className="muted">{archiveMessage}</p>}
          {readingArchive ? <p role="status" className="muted">正在校验归档。</p> : archive ? <div data-testid="archive-view" data-task-id={archive.taskId}>
            <p className="muted">从所选文件读取，仅供查阅。</p><Trace events={archive.events} viewId="archive" />
          </div> : currentEvents.length ? <Trace events={currentEvents} viewId="local" /> :
            <p className="empty">创建任务后可在这里核对原文、产物与交接，也可以打开已有归档。</p>}
        </section>
      </div>
    </main>
  </div>
}

import { Fragment, useState, useSyncExternalStore } from 'react'
import { availableScenarios, canDelegate, choiceLabel, choices, delegatedChoice, nativeChoice, nativeProfiles, scenarioNames } from './contract'
import type { Choice, RoomPort as Port, Scenario, Snapshot, Source, Task } from './contract'
import './delegation.css'

const sourceLabels = { yan: 'Yan 亲选', parent: '母对话分配', inherit: 'Yan 指定沿用母选择' }
const statusLabels: Record<string, string> = {
  planned: '待模拟发送', blocked: '派发前已停止', completed: '模拟已完成',
  interrupted_needs_review: '结果待核对', aborted: '已中止',
}
function ChoiceOptions() {
  return <><option value="">请选择模型与档位</option>
    {choices.map(choice => <option key={choice.id} value={choice.id}>{choiceLabel(choice)}</option>)}</>
}
function ChoiceNote({ choice }: { choice?: Choice | null }) {
  return choice ? <span>{choiceLabel(choice)} <code>{choice.modelId} · {choice.effort}</code></span> : <span>尚未选择</span>
}
function SourceOptions() {
  return <><option value="parent">由母对话按任务分配</option><option value="inherit">由 Yan 指定沿用当前母选择</option>
    <option value="yan">由 Yan 指定</option></>
}
function evidBool(value: boolean | null, yes: string, no: string) {
  return value == null ? '未知' : value ? yes : no
}

function NativeFacts({ title, rows }: { title: string; rows: [string, string][] }) {
  return <section className="readout"><h4>{title}</h4>
    <dl>{rows.map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}</dl>
  </section>
}

function nativeSource(profile: Profile, assignedBy?: 'yan' | 'parent') {
  const { source } = nativeProfiles[profile]
  const actor = (assignedBy ?? (source === 'parent' ? 'parent' : 'yan')) === 'yan' ? 'Yan' : '母对话'
  if (source === 'inherit') return actor + ' 指定沿用样本上级选择'
  if (profile === 'agy_inherit' || profile === 'codex_agent_inherit') return actor + '分配继承上级选择'
  if (profile === 'codex_fork') return actor + '分配沿用上级线程配置的分支'
  return actor === 'Yan' ? 'Yan 亲选' : '母对话分配'
}
const packetNames = {
  child_result: '子任务结果', replacement: '型号替代', progress: '进度', branch: '会话分支', model_summary: '模型用量汇总',
}
type Profile = keyof typeof nativeProfiles
type Binding = NonNullable<Task['nativePlan']>['binding']
function bindingRows(binding: Binding): [string, string][] {
  return [['子任务', binding.taskId], ['会话', binding.sessionId], ['线程', binding.threadId],
    ['轮次', binding.turnId], ['操作', binding.operationId]]
}

function NativeDetails({ task, snapshot, port }: { task: Task; snapshot: Snapshot; port: Port }) {
  const [note, setNote] = useState('')
  const [message, setMessage] = useState('')
  const plan = task.nativePlan
  if (!plan) return null
  const handshake = snapshot.previews[task.id]?.handshake
  const profile = nativeProfiles[plan.profile]
  return <details className="native" data-testid="native-assignment"><summary>原生协议对照</summary>
    <p className="native-intro">{profile.label} · 合成样本。下列会话、线程和轮次编号用于 AI Room 本地关联。</p>
    <div className="native-grid">
      <NativeFacts title="原生选择" rows={[
        ['指派来源', nativeSource(plan.profile, plan.assignedBy)], ['选择种类', plan.kind], ['模型原值', plan.rawModel ?? '未显式给出'],
        ['推理档位原值', plan.rawEffort ?? '未显式给出'], ['目标完整型号', plan.target.modelId], ['目标推理档位', plan.target.effort],
      ]} />
      <NativeFacts title="操作关联" rows={[...bindingRows(plan.binding), ['上级会话', plan.parentSessionId ?? '未关联'],
        ['上级选择完整型号', plan.parentSelection?.modelId ?? '未知'], ['上级选择推理档位', plan.parentSelection?.effort ?? '未知'],
        ['分支来源线程', plan.forkedFromThreadId ?? '无']]} />
    </div>
    <section className="native-grid" data-testid="native-handshake">
      {handshake ? <><NativeFacts title="发送前的子任务读数" rows={[
        ['握手模型原值', handshake.rawModel ?? '未知'], ['握手档位原值', handshake.rawEffort ?? '未知'],
        ['报告完整型号', handshake.reportedModel ?? '未知'], ['报告推理档位', handshake.reportedEffort ?? '未知'],
        ['操作关联', handshake.matched ? '吻合' : '未匹配'],
      ]} /><NativeFacts title="读数所属操作" rows={bindingRows(handshake.binding)} /></> : <p className="native-intro">尚无子任务握手记录。</p>}
    </section>
    <section data-testid="native-receipt" aria-label="原生回执"><h4>合成回执明细</h4>
      {task.nativeReceipt?.length ? task.nativeReceipt.map((packet, index) => <details className="packet" key={index}>
        <summary>{packetNames[packet.kind]} <span>{packet.binding.taskId} · {packet.binding.operationId}</span></summary>
        {packet.kind === 'model_summary' && <p className="native-intro">此记录是模型用量汇总。可归属的结果另见与本子任务和轮次匹配的完成回执。</p>}
        <div className="native-grid"><NativeFacts title="回执字段" rows={[
          ['记录类型', packet.kind], ['报告状态', packet.status ?? '未报告'], ['报告型号', packet.modelId ?? '未报告'], ['报告档位', packet.effort ?? '未报告'],
          ...(packet.models ? [['汇总模型', packet.models.join('、')]] as [string, string][] : []),
        ]} /><NativeFacts title="回执所属操作" rows={bindingRows(packet.binding)} /></div></details>)
        : <p className="native-intro">尚无本次模拟的回执包。</p>}
      {task.receipt && <p className="native-outcome">{task.receipt}</p>}
    </section>
    {(plan.profile === 'agy_tier' || plan.profile === 'agy_inherit') && <p className="native-intro">
      档位或继承值只描述原生选择。要演练按完整型号与档位指派，可创建 Antigravity 独立会话样本。</p>}
    {plan.provider === 'antigravity' && <section data-testid="native-notes" className="native-notes">
      <h4>子会话进度与跟进</h4><p>当前进度 · {statusLabels[task.status]}</p>
      {task.nativeNotes.length > 0 && <ol>{task.nativeNotes.map(entry => <li key={entry.seq}><small>#{entry.seq}</small> {entry.text}</li>)}</ol>}
      <form className="native-controls" onSubmit={event => {
        event.preventDefault()
        if (note.trim() && port.dispatch({type:'native_note', taskId: task.id, sessionId:plan.binding.sessionId, text:note, expectSeq:snapshot.seq})) {
          setNote(''); setMessage('已保存到本地子会话。')
        }
      }}><label>子会话跟进<textarea rows={2} aria-label="子会话跟进" value={note} onChange={event => setNote(event.target.value)} placeholder="记录此子会话的进度或问题" /></label>
        <button type="submit" disabled={!note.trim()}>记录跟进</button></form>
      {message && <small aria-live="polite">{message}</small>}
    </section>}
  </details>
}

function TaskCard({ task, snapshot, port }: { task: Task; snapshot: Snapshot; port: Port }) {
  const [source, setSource] = useState<Source>(task.source)
  const [choiceId, setChoiceId] = useState<string>(task.source === 'yan' ? task.choice.id : '')
  const [feedback, setFeedback] = useState('')
  const child = task.scope === 'child'
  const editable = task.opId === null && (task.status === 'planned' || task.status === 'blocked')
  const linkedParent = task.parentTaskId ? snapshot.tasks.find(t => t.id === task.parentTaskId) : undefined
  const parentBlocked = editable && Boolean(task.parentTaskId) && (!linkedParent || !canDelegate(linkedParent))
  const check = snapshot.previews[task.id]
  const pending = task.status === 'interrupted_needs_review'
  const chosenForEdit = source === 'inherit' ? snapshot.parent : source === 'parent' ? delegatedChoice(task.text) : choices.find(c => c.id === choiceId)
  return <article className={'task status-' + task.status} data-task-id={task.id}
    data-child-id={child ? task.id : ''} data-op-id={task.opId ?? ''} data-status={task.status}
    data-scope={task.scope} data-parent-task-id={task.parentTaskId ?? ''} data-choice-id={task.choice.id} data-model={task.choice.modelId}
    data-native-profile={task.nativePlan?.profile ?? ''} data-tier={task.choice.effort} data-source={task.source}>
    <header className="task-head"><div className="task-heading"><span className="meta">{child ? '子任务' : '母对话任务'} · {task.id}</span>
      <h3>{task.text}</h3>{child && <small className="belongs">隶属{task.parentTaskId ? '母任务 ' + task.parentTaskId : '当前母对话'}</small>}</div><span className="pill status">{parentBlocked ? '母任务已阻断' : statusLabels[task.status] ?? task.status}</span></header>
    <div className="assignment"><span className="label">{task.nativePlan ? nativeSource(task.nativePlan.profile, task.nativePlan.assignedBy) + ' · 样本目标' : sourceLabels[task.source]}</span><ChoiceNote choice={task.choice} /></div>
    {child && !task.nativePlan && editable && <details className="edit"><summary>调整子任务分工</summary>
      <form className="edit-form" onSubmit={event => {
        event.preventDefault()
        if (port.dispatch({ type: 'select_child', taskId: task.id, source,
          ...(source === 'yan' && choiceId ? { choiceId } : {}), expectSeq: snapshot.seq })) setFeedback('子任务分工已保存。')
      }}>
        <label>调整分配来源<select aria-label="调整分配来源" disabled={task.source === 'yan'} value={source} onChange={event => setSource(event.target.value as Source)}><SourceOptions /></select></label>
        {source === 'yan' && <label>调整模型与档位<select aria-label="调整模型与档位" value={choiceId} onChange={event => setChoiceId(event.target.value)}><ChoiceOptions /></select></label>}
        {source !== 'yan' && <div><span className="label">将使用</span><ChoiceNote choice={chosenForEdit} /></div>}
        <button type="submit" disabled={!chosenForEdit || source === task.source && chosenForEdit.id === task.choice.id}>保存子任务分工</button>
      </form></details>}
    <div className="check-grid">
      <section data-testid="preflight" className="readout"><h4>发送前预检</h4>
        {check ? <><dl><dt>有效模型</dt><dd>{check.effectiveModel ?? '未知'}</dd>
          <dt>有效档位</dt><dd>{check.effectiveEffort ?? '未知'}</dd>
          <dt>型号可用</dt><dd>{evidBool(check.available, '可用', '不可用')}</dd>
          <dt>用量渠道（模拟）</dt><dd data-testid="usage-route">{check.route ?
            ({personal_subscription:'个人订阅',api_organization:'API 组织',unknown:'未知'}[check.route.channel] + ' · ' + check.route.provider + ' · ' + check.route.operationId)
            : '历史未记录'}</dd>
          <dt>订阅内</dt><dd>{evidBool(check.included, '是', '否')}</dd>
          <dt>使用付费 credits</dt><dd>{evidBool(check.paidCredits, '是', '否')}</dd></dl>
        <p>{check.reason}</p></> : <p>未保存发送前预检记录。</p>}</section>
      <section data-testid="receipt" className="readout"><h4>模拟回执</h4>
        <dl><dt>报告型号</dt><dd>{task.observedModel ?? '未知'}</dd><dt>报告档位</dt><dd>{task.observedEffort ?? '未知'}</dd>
          <dt>操作编号</dt><dd>{task.opId ?? '未派发'}</dd>
          <dt>完成依据</dt><dd data-testid="confirmation-basis">{task.basis === 'session_preflight' ? '本操作发送前的会话读数' : task.basis === 'request_observation' ? (task.nativePlan ? '本子任务的合成完成回执' : '本操作的模拟请求观测') : '尚无'}</dd></dl>
        <p>{task.receipt ?? '尚无回执。'}</p></section>
    </div>
    {(parentBlocked || task.reason) && <p className="task-reason" data-testid="reason">{parentBlocked ? check?.reason ?? '所属母任务已停止。' : task.reason}</p>}
    {editable && <div className="task-actions"><label>模拟条件<select aria-label="模拟条件" value={task.scenario}
      onChange={event => { setFeedback(''); port.dispatch({ type: 'scenario', taskId: task.id, scenario: event.target.value as Scenario, expectSeq: snapshot.seq }) }}>
      {availableScenarios(task).map(key => <option key={key} value={key}>{scenarioNames[key]}</option>)}</select></label>
      <button className="primary" disabled={task.status === 'blocked' || parentBlocked} onClick={() => { setFeedback(''); port.dispatch({ type: 'send', taskId: task.id, expectSeq: snapshot.seq }) }}>模拟发送</button></div>}
    {(pending || editable) && <button className="quiet" onClick={() => { setFeedback(''); port.dispatch({ type: 'abort', taskId: task.id, expectSeq: snapshot.seq }) }}>中止任务</button>}
    {task.status === 'completed' && task.opId && <button className="quiet" onClick={() => {
      port.dispatch({ type: 'ack', taskId: task.id, opId: task.opId! })
      setFeedback('已模拟重复回执，可核对事件记录及派发次数。')
    }}>模拟重复回执</button>}
    {feedback && <span className="feedback" aria-live="polite">{feedback}</span>}
    {task.nativePlan && <NativeDetails task={task} snapshot={snapshot} port={port} />}
  </article>
}

export default function App({ port }: { port: Port }) {
  const snapshot = useSyncExternalStore(port.subscribe, port.export, port.export)
  const [motherChoice, setMotherChoice] = useState<string>(snapshot.parent?.id ?? '')
  const [scope, setScope] = useState<Task['scope']>('child')
  const [source, setSource] = useState<Source>('parent')
  const [childChoice, setChildChoice] = useState('')
  const [nativeProfile, setNativeProfile] = useState<Profile | ''>('')
  const [parentTask, setParentTask] = useState('')
  const [text, setText] = useState('')
  const [feedback, setFeedback] = useState('')
  const profile = scope === 'child' && nativeProfile ? nativeProfile : null
  const assignedSource = profile ? nativeProfiles[profile].source : source
  const isYanChild = scope === 'child' && source === 'yan' && !profile
  const parentChoices = snapshot.tasks.filter(canDelegate)
  const nativePlans = new Map(snapshot.tasks.map(task => [task.id, task.nativePlan]))
  const invalidParent = scope === 'child' && Boolean(parentTask) && !parentChoices.some(task => task.id === parentTask)
  const preview = profile ? nativeChoice(profile, snapshot.parent) : scope === 'parent' || source === 'inherit' ? snapshot.parent
    : isYanChild ? choices.find(c => c.id === childChoice) : text.trim() ? delegatedChoice(text.trim()) : null
  return <><header className="appbar"><span className="monogram" aria-hidden="true">A</span><strong>AI Room</strong>
    <span className="bar-path">/ &nbsp; Claude</span><span className="mode">离线模拟</span></header>
    <main className="workspace"><header className="page-head"><div><h1>Claude 对话分工</h1>
      <p>核对母对话与子任务的手选模型、分工及回执。创建子任务时可选 Claude、Codex 或 Antigravity 的原生协议样本。</p></div>
      <div className="counts"><div><strong data-testid="simulated-sends">{snapshot.simulatedSends}</strong><span>模拟派发</span></div>
        <div><strong data-testid="real-requests">{snapshot.realRequests}</strong><span>真实请求</span></div></div></header>
    <div className="setup"><section className="panel mother"><h2>母对话</h2>
      <div className="current" data-testid="parent-choice" data-choice-id={snapshot.parent?.id ?? ''}>
        <span className="label">当前生效 · Yan 亲选</span><ChoiceNote choice={snapshot.parent} /></div>
      <form onSubmit={event => {
        event.preventDefault()
        if (motherChoice && port.dispatch({ type: 'select_parent', choiceId: motherChoice, expectSeq: snapshot.seq })) setFeedback('母对话选择已保存。')
      }}><label>母对话模型与档位<select aria-label="母对话模型与档位" value={motherChoice} onChange={event => setMotherChoice(event.target.value)}><ChoiceOptions /></select></label>
        <button type="submit" disabled={!motherChoice || motherChoice === snapshot.parent?.id}>保存母对话选择</button></form>
      <p className="hint">此选择会保存在本机。子任务的单独分配只影响该任务。</p></section>
    <section className="panel compose"><h2>创建分工</h2><form onSubmit={event => {
      event.preventDefault()
      if (port.dispatch({ type: 'plan', scope, source: scope === 'parent' ? 'yan' : assignedSource, text,
        ...(profile ? {nativeProfile: profile} : {}),
        ...(scope === 'child' && parentTask ? { parentTaskId: parentTask } : {}),
        ...(isYanChild && childChoice ? { choiceId: childChoice } : {}), expectSeq: snapshot.seq })) {
        setText(''); setNativeProfile(''); setFeedback('任务已加入，下方可核对并模拟发送。')
      }
    }}><div className="form-grid"><label>任务类型<select aria-label="任务类型" value={scope} onChange={event => setScope(event.target.value as Task['scope'])}>
      <option value="child">子任务</option><option value="parent">母对话任务</option></select></label>
      {scope === 'child' && <label>分配来源<select aria-label="分配来源" disabled={Boolean(profile)} value={assignedSource} onChange={event => setSource(event.target.value as Source)}>{profile ? <option value={assignedSource}>{nativeSource(profile)}（样本）</option> : <SourceOptions />}</select></label>}</div>
      {scope === 'child' && <label>原生样本<select aria-label="原生样本" value={nativeProfile} onChange={event => setNativeProfile(event.target.value as Profile | '')}>
        <option value="">常规 Claude 分工</option>
        {Object.entries(nativeProfiles).map(([key, spec]) => <option key={key} value={key}>{spec.label}</option>)}</select></label>}
      {scope === 'child' && snapshot.tasks.some(t => t.scope === 'parent') && <label>所属母任务<select aria-label="所属母任务" value={invalidParent ? 'unavailable' : parentTask} onChange={event => setParentTask(event.target.value)}>
        {invalidParent && <option value="unavailable" disabled>原母任务已停止，请重新选择</option>}
        <option value="">当前母对话</option>{parentChoices.map(t => <option key={t.id} value={t.id}>{t.id} · {t.text}</option>)}</select></label>}
      <label>任务内容<textarea rows={2} aria-label="任务内容" required value={text} placeholder="例如：复核课程提纲中的三个检查点" onChange={event => setText(event.target.value)} /></label>
      {isYanChild && <label>子任务模型与档位<select aria-label="子任务模型与档位" value={childChoice} onChange={event => setChildChoice(event.target.value)}><ChoiceOptions /></select></label>}
      <p className="preview" data-testid="assignment-preview"><span className="label">{profile ? '样本的预期目标' : '本次计划'}</span>
        {preview ? <ChoiceNote choice={preview} /> : source === 'parent' && scope === 'child' && !text.trim() ? '输入任务内容后显示母对话分配。' : '等待明确选择。'}</p>
      <button type="submit" className="primary" disabled={!text.trim() || !snapshot.parent || !preview || invalidParent}>加入任务列表</button>
      {invalidParent && <span className="feedback">母任务 {parentTask} 现已停止，新子任务需重新选择归属。</span>}
      {!snapshot.parent && <span className="feedback">请先保存母对话模型与档位。</span>}
    </form></section></div>
    <p className="sr-only" role="status">{feedback}</p>
    <section className="tasks"><h2>任务列表 <small>{snapshot.tasks.length}</small></h2>
      {!snapshot.tasks.length && <div className="empty">尚无任务。保存母对话选择后，可在「创建分工」加入第一项。</div>}
      {snapshot.tasks.map(task => <TaskCard key={task.id} task={task} snapshot={snapshot} port={port} />)}</section>
    <details className="events" data-testid="events"><summary>事件记录 <small>{snapshot.events.length}</small></summary>
      {snapshot.events.length ? <ol>{snapshot.events.map(event => {
        const plan = event.nativePlan ?? (event.taskId ? nativePlans.get(event.taskId) : null)
        const assignment = plan ? nativeSource(plan.profile, plan.assignedBy) : event.source ? sourceLabels[event.source] : null
        return <li key={event.seq} data-event-kind={event.kind}>
        <span className="seq">#{event.seq}</span><div><strong>{event.text}</strong>
          <small>{[event.taskId, event.parentTaskId ? '所属母任务 ' + event.parentTaskId : null, event.opId, assignment ? '指派 · ' + assignment : null, event.choice ? choiceLabel(event.choice) : null].filter(Boolean).join(' · ')}</small></div></li>})}</ol>
       : <p>尚无记录。</p>}</details>
    <footer>本机离线演练 · 模型目录、订阅条件及回执均为模拟数据。</footer></main></>
}

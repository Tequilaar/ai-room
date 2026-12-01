import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent } from 'react'
import { Avatar, BrandMark, Icon } from '../../src/ui/visuals'
import { agents, agentNames, blockReason, catalog, choiceLabel, scenarioNames } from './room'
import type { Agent, Choice, Entry, RoomPort, Scenario } from './room'
import './room.css'

function displayChoice(choice: Choice | null) {
  return choice ? choiceLabel(choice) : '尚未选择'
}

function Message({ entry }: { entry: Entry }) {
  const blocked = entry.kind === 'blocked'
  const from = entry.from === 'yan' ? 'Yan' : agentNames[entry.from]
  return (
    <article
      className={'message' + (blocked ? ' blocked' : '')}
      data-agent={entry.agent} data-from={entry.from} data-status={entry.kind}
      data-model={entry.choice?.model ?? ''} data-tier={entry.choice?.tier ?? ''} data-seq={entry.seq}
    >
      <Avatar actor={entry.from} small />
      <div className="message-body">
        <div className="message-head">
          <strong>{from} → {agentNames[entry.agent]}</strong>
          <small>{displayChoice(entry.choice)}</small>
          {blocked && <small className="blocked-tag">已停发</small>}
          {!blocked && entry.from !== 'yan' && <small>自动接力</small>}
        </div>
        <p>{entry.text}</p>
      </div>
    </article>
  )
}

export default function App({ port }: { port: RoomPort }) {
  const room = useSyncExternalStore(port.subscribe, port.export, port.export)
  const [agent, setAgent] = useState<Agent>('neon')
  const [handoff, setHandoff] = useState<Agent | ''>('')
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const history = useRef<HTMLDivElement>(null)
  const followTail = useRef(true)
  const selection = room.selections[agent]
  const available = catalog[agent]
  const isListed = selection && available.some((c) =>
    c.id === selection.id && c.model === selection.model && c.tier === selection.tier)
  const selectorValue = selection ? (isListed ? selection.id : 'previous:' + selection.id) : ''
  const reason = blockReason(room, agent)
  const handoffReason = handoff ? blockReason(room, handoff) : null

  useEffect(() => {
    const node = history.current
    if (node && followTail.current) node.scrollTop = node.scrollHeight
  }, [room.entries.length])

  function switchSeat(next: Agent) {
    if (agent === next) return
    setAgent(next)
    setHandoff('')
    setError('')
  }

  function dispatch(command: Parameters<RoomPort['dispatch']>[0]) {
    try {
      setError('')
      return port.dispatch(command)
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : '本地写入失败，操作尚未保存。')
      return false
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    if (!draft.trim()) return
    followTail.current = true
    const sent = dispatch({ type: 'send', agent, text: draft, ...(handoff && { handoff }) })
    if (sent) setDraft('')
  }

  return (
    <div className="model-room">
      <aside className="sidebar">
        <div className="traffic" aria-hidden="true"><i /><i /><i /></div>
        <div className="brand"><BrandMark /><span>AI Room</span></div>
        <h2 className="seat-title">发送席位</h2>
        <nav className="seat-list" aria-label="发送席位">
          {agents.map((seat) => (
            <button type="button" className="seat" key={seat} aria-label={'选择席位 ' + agentNames[seat]}
              aria-pressed={agent === seat} onClick={() => switchSeat(seat)}>
              <Avatar actor={seat} />
              <span className="seat-copy">
                <strong>{agentNames[seat]}</strong>
                <small>{displayChoice(room.selections[seat])}</small>
              </span>
              {agent === seat && <Icon name="right" size={14} />}
            </button>
          ))}
        </nav>
        <div className="owner"><Avatar actor="yan" /><div><strong>Yan</strong><small>本地会话</small></div></div>
      </aside>

      <main className="workspace">
        <header className="toolbar">
          <span className="workspace-name"><Icon name="room" size={17} />AI Room / 群聊</span>
          <span className="local-badge" title="所有消息仅在本机模拟，真实派发已关闭"><i aria-hidden="true" />仅离线模拟</span>
        </header>
        <div className="main-content">
          <div className="heading">
            <div><h1>模型选择</h1><p>从模拟目录选择模型与档位，每个席位保留自己的选择。</p></div>
            <label className="field scenario-field">
              <span>{agentNames[agent]} 的模拟场景</span>
              <select aria-label="模拟场景" value={room.scenarios[agent]} onChange={(e) =>
                dispatch({ type: 'scenario', agent, scenario: e.currentTarget.value as Scenario })}>
                {(Object.keys(scenarioNames) as Scenario[]).map((scene) =>
                  <option value={scene} key={scene}>{scenarioNames[scene]}</option>)}
              </select>
            </label>
          </div>
          <section className="timeline" aria-label="群聊记录">
            <div className="thread-head"><h2 className="thread-label"><Icon name="chat" size={16} />模拟消息</h2></div>
            <div ref={history} className="message-log" role="log" aria-label="模拟消息记录" aria-live="polite"
              onScroll={(e) => {
                const node = e.currentTarget
                followTail.current = node.scrollHeight - node.clientHeight - node.scrollTop < 30
              }}>
              {room.entries.length === 0 ? (
                <div className="empty">
                  <span className="empty-icon"><Icon name="chat" size={21} /></span>
                  <strong>还没有模拟消息</strong>
                  <p>从下方发送第一条消息，查看本次选用的模型。</p>
                </div>
              ) : room.entries.map((entry) => <Message key={entry.seq} entry={entry} />)}
            </div>
          </section>
          <form className="composer" onSubmit={submit} aria-label="发送模拟消息">
            <div className="composer-fields">
              <label className="field">
                <span>{agentNames[agent]} 的模型与档位</span>
                <select aria-label="模型与档位" value={selectorValue} onChange={(e) =>
                  dispatch({ type: 'select', agent, choiceId: e.currentTarget.value })}>
                  <option value="" disabled>请选择模型与档位</option>
                  {selection && !isListed && <option value={selectorValue} disabled>{choiceLabel(selection)}（不可用）</option>}
                  {available.map((choice) => <option key={choice.id} value={choice.id}>{choiceLabel(choice)}</option>)}
                </select>
              </label>
              <label className="field">
                <span>自动接力目标</span>
                <select aria-label="自动接力目标" value={handoff}
                  onChange={(e) => setHandoff(e.currentTarget.value as Agent | '')}>
                  <option value="">不接力</option>
                  {agents.filter((seat) => seat !== agent).map((seat) =>
                    <option key={seat} value={seat}>{agentNames[seat]}</option>)}
                </select>
              </label>
            </div>
            <textarea aria-label="模拟消息" placeholder={'发给 ' + agentNames[agent] + ' 的模拟消息…'} rows={2}
              value={draft} onChange={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  e.currentTarget.form?.requestSubmit()
                }
              }} />
            <div className="send-row">
              <div className="route-summary">
                <span className="route-label" data-testid="effective-selection">
                  <Icon name="at" size={14} />{agentNames[agent]} · {displayChoice(selection)}
                </span>
                {handoff && <span className="route-label" data-testid="handoff-selection">
                  <Icon name="handoff" size={14} />接力给 {agentNames[handoff]} · {displayChoice(room.selections[handoff])}
                </span>}
              </div>
              <button type="submit" className="send" disabled={!draft.trim()} aria-label="发送模拟消息">
                <Icon name="arrow" size={15} />发送模拟消息
              </button>
            </div>
            {(reason || handoffReason) && <div role="status" className="notice">
              {reason && <p>{reason}</p>}
              {handoff && handoffReason && <p>接力将停止。{handoffReason}</p>}
            </div>}
            {error && <p role="alert" className="notice">{error}</p>}
          </form>
        </div>
      </main>
    </div>
  )
}

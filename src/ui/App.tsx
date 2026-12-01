import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { actions, actorNames, agents, isOpen, scenarios } from '../room/contract'
import type { Actor, Command, RoomPort, Scenario, WriteAction } from '../room/contract'
import { EventRow, Inspector, statusNames, TaskActions } from './panels'
import type { InspectTab } from './panels'
import { Avatar, BrandMark, Icon } from './visuals'
import type { IconName } from './visuals'
import './room.css'

const seats = ['yan', ...agents] as const
const scripts: Record<Scenario, [IconName, string]> = {
  success: ['handoff', 'Neon → Claude → Codex'],
  hop_limit: ['history', '自动接力达到 3 跳后停下'],
  approval: ['shield', '批准或拒绝高危写入，验证暂停'],
  scope: ['lock', '清单外动作触发单次审批'],
  quota: ['cpu', '席位额度耗尽后停止派发'],
  contention: ['handoff', '观察写入拦截，手动移交写锁'],
  recovery: ['history', '写入结果未知时刷新并核对'],
  checkpoints: ['stack', '生成两份独立的 JSONL 快照'],
}
const sceneList = Object.keys(scenarios) as Scenario[]
function SeatsDiagram() {
  return (
    <div className="seats-diagram" aria-label="正常接力顺序 Yan、Neon、Claude、Codex">
      <div className="diagram-track" aria-hidden="true" />
      {seats.map((s, i) => (
        <div className="diagram-seat" key={s}>
          <div className={'diagram-platform platform-' + s}>
            <Avatar actor={s} />
          </div>
          <b>{actorNames[s]}</b>
          {i < 3 && (
            <span className="next-mark" aria-hidden="true">
              ›
            </span>
          )}
        </div>
      ))}
    </div>
  )
}
function Welcome({ play, paused }: { play: () => void; paused: boolean }) {
  return (
    <section className="welcome">
      <div className="route-grid">
        <SeatsDiagram />
      </div>
      <div className="welcome-copy">
        <div>
          <h2>从一句 @Neon 开始</h2>
          <p>发消息记录想法，或点名一位成员开始协作。</p>
        </div>
        <button
          className="welcome-run"
          disabled={paused}
          title={paused ? '请先解除全局暂停' : undefined}
          onClick={play}
        >
          <Icon name="play" size={14} />
          试运行正常接力
        </button>
      </div>
    </section>
  )
}

export function App({ port }: { port: RoomPort }) {
  const snapshot = useCallback(() => port.export(), [port])
  const subscribe = useCallback((f: () => void) => port.subscribe(f), [port])
  const room = useSyncExternalStore(subscribe, snapshot, snapshot)
  const task = room.task
  const active = isOpen(task)
  const [dialog, setDialog] = useState<'scripts' | 'scopes' | null>(null)
  const [sheet, setSheet] = useState<'nav' | 'inspector' | null>(null)
  const [tab, setTab] = useState<InspectTab>('text')
  const [selected, setSelected] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  const [scopes, setScopes] = useState<WriteAction[] | undefined>(undefined)
  const [notice, setNotice] = useState('')
  const [mention, setMention] = useState(false)
  const [unread, setUnread] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const timeline = useRef<HTMLDivElement>(null)
  const atTail = useRef(true)
  const visibleEvent = room.events.find((e) => e.seq === selected) ?? room.events[room.events.length - 1]
  function send(command: Command) {
    try {
      port.dispatch(command)
      setNotice('')
      return true
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '操作未保存，请重试。')
      return false
    }
  }
  useEffect(() => {
    const d = dialogRef.current
    if (dialog && !d?.open) d?.showModal()
    else if (!dialog && d?.open) d.close()
  }, [dialog])
  useEffect(() => {
    if (!sheet && !mention) return
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setSheet(null)
        setMention(false)
      }
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [sheet, mention])
  useEffect(() => {
    const node = timeline.current
    if (!node) return
    if (atTail.current) node.scrollTop = node.scrollHeight
    else setUnread(true)
  }, [room.events.length])
  function jumpToTail() {
    const el = timeline.current
    if (el) {
      el.scrollTop = el.scrollHeight
      atTail.current = true
      setUnread(false)
    }
  }
  function play(scenario: Scenario) {
    if (active || room.paused) return
    if (send({ type: 'play', scenario, ...(scopes ? { scopes } : {}) })) {
      setDialog(null)
      setSheet(null)
      setScopes(undefined)
      atTail.current = true
      setSelected(null)
      setTab('text')
    }
  }
  function chooseMention(actor: Actor) {
    setDraft((d) => d + (d && !/\s$/.test(d) ? ' ' : '') + '@' + actorNames[actor] + ' ')
    setMention(false)
    setSheet(null)
    inputRef.current?.focus()
  }
  function submit() {
    if (!draft.trim()) return
    if (send({ type: 'send', text: draft, ...(scopes ? { scopes } : {}) })) {
      if (port.export().task?.id !== task?.id) setScopes(undefined)
      setDraft('')
      setMention(false)
      atTail.current = true
      setSelected(null)
    }
  }
  function inspect(seq: number) {
    setSelected(seq)
    setTab('text')
    if (window.matchMedia('(max-width: 1030px)').matches) setSheet('inspector')
  }
  function download(id: string) {
    try {
      const data = port.export(id)
      const url = URL.createObjectURL(new Blob([data], { type: 'application/x-ndjson;charset=utf-8' }))
      const a = document.createElement('a')
      a.href = url
      a.download = id + '.jsonl'
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 2000)
      setNotice('')
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '此快照无法导出。')
    }
  }
  const taskStatus = room.paused ? '已暂停' : task ? statusNames[task.status] : '空闲'
  const scopeInputs = (Object.keys(actions) as WriteAction[]).map((a) => (
    <label key={a}>
      <input
        type="checkbox"
        checked={(scopes ?? ['draft']).includes(a)}
        onChange={(e) => {
          const checked = e.currentTarget.checked
          setScopes((prev) => {
            const before: WriteAction[] = prev ?? ['draft']
            return checked ? [...before, a] : before.filter((x) => x !== a)
          })
        }}
      />
      {actions[a]}
    </label>
  ))
  return (
    <div className={'room-app' + (sheet ? ' sheet-' + sheet : '')}>
      {sheet && <button className="sheet-scrim" aria-label="关闭面板" onClick={() => setSheet(null)} />}
      <aside className="sidebar" aria-label="房间导航">
        <div className="sidebar-top">
          <div className="traffic" aria-hidden="true">
            <i />
            <i />
            <i />
          </div>
          <button className="mobile-close icon-btn" aria-label="关闭导航" onClick={() => setSheet(null)}>
            <Icon name="close" />
          </button>
        </div>
        <div className="brand">
          <BrandMark />
          <span>AI Room</span>
        </div>
        <nav className="workspace-nav">
          <h2>工作区</h2>
          <button
            className="room-link"
            aria-current="page"
            onClick={() => {
              setSheet(null)
              jumpToTail()
            }}
          >
            <Icon name="chat" size={18} />
            <span>协作房间</span>
            <i />
          </button>
          <button
            className="scripts-link"
            onClick={() => {
              setSheet(null)
              setDialog('scripts')
            }}
          >
            <Icon name="scripts" size={18} />
            <span>模拟剧本</span>
          </button>
        </nav>
        <section className="seat-list">
          <h2>
            房间成员 <span>{seats.length}</span>
          </h2>
          {seats.map((a) => (
            <div className="member" key={a}>
              <Avatar actor={a} />
              <div>
                <b>{actorNames[a]}</b>
                <span>{a === 'yan' ? '房间所有者' : active && task.agent === a ? taskStatus : '待命'}</span>
              </div>
              <i className={'seat-dot' + (a === 'yan' || (active && task.agent === a) ? ' online' : '')} />
            </div>
          ))}
        </section>
        <div className="sidebar-footer">
          <i className="local-led" />
          <div>
            <b>本地模拟</b>
            <span>数据保存在此浏览器</span>
          </div>
          <span className="p0">P0</span>
        </div>
      </aside>
      <header className="toolbar">
        <button className="icon-btn open-nav" onClick={() => setSheet('nav')} aria-label="打开房间导航">
          <Icon name="menu" />
        </button>
        <div className="crumb">
          <Icon name="grid" size={15} />
          <span>工作区</span>
          <i>/</i>
          <b>协作房间</b>
        </div>
        <div className="toolbar-actions">
          <div className="mini-seats" aria-label="四席状态">
            {seats.map((a) => (
              <span
                key={a}
                title={
                  actorNames[a] +
                  ' · ' +
                  (a === 'yan' ? '在线' : active && task.agent === a ? taskStatus : '待命')
                }
              >
                <Avatar actor={a} small />
              </span>
            ))}
          </div>
          <span className="task-pill" title={task?.id ?? '房间没有活跃任务'}>
            <i className={active ? 'engaged' : ''} />
            {taskStatus}
          </span>
          <span className="writer-pill" title="当前写锁">
            <Icon name="lock" size={12} />
            {task?.writer ? actorNames[task.writer] : '无写锁'}
          </span>
          <button
            className="toolbar-btn pause"
            aria-label={room.paused ? '解除全局暂停' : '全局暂停'}
            onClick={() => send({ type: room.paused ? 'resume' : 'pause' })}
          >
            <Icon name={room.paused ? 'play' : 'pause'} size={14} />
            <span>{room.paused ? '恢复' : '暂停'}</span>
          </button>
          <button className="toolbar-btn scripts" aria-label="选择剧本" onClick={() => setDialog('scripts')}>
            <Icon name="scripts" size={16} />
            剧本
            <Icon name="chevron" size={12} />
          </button>
          <button
            className="icon-btn open-inspector"
            onClick={() => setSheet((s) => (s === 'inspector' ? null : 'inspector'))}
            aria-label="切换检视器"
          >
            <Icon name="inspect" />
          </button>
        </div>
      </header>
      <main className="channel">
        <div className="channel-heading">
          <div className="channel-glyph">
            <Icon name="chat" size={23} />
          </div>
          <div>
            <h1>协作房间</h1>
            <p>Yan、Neon、Claude 和 Codex</p>
          </div>
          <span className="message-count">
            <b>{room.events.length}</b> 条事件
          </span>
        </div>
        <div
          className="timeline"
          ref={timeline}
          onScroll={() => {
            const el = timeline.current
            if (el) {
              atTail.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
              if (atTail.current) setUnread(false)
            }
          }}
        >
          {room.events.length === 0 ? (
            <Welcome play={() => play('success')} paused={room.paused} />
          ) : (
            <div className="event-list">
              <div className="timeline-label">
                <span>房间记录</span>
                <i />
              </div>
              {room.events.map((e) => (
                <EventRow
                  key={e.event_id}
                  event={e}
                  selected={e.seq === selected}
                  inspect={() => inspect(e.seq)}
                />
              ))}
            </div>
          )}
        </div>
        {unread && (
          <button className="jump-tail" onClick={jumpToTail}>
            查看最新事件 ↓
          </button>
        )}
        {active && (
          <div className="action-area">
            <TaskActions key={task.id} task={task} paused={room.paused} send={send} />
          </div>
        )}
        <div className="composer-wrap">
          <form
            className="composer"
            data-testid="composer"
            onSubmit={(e) => {
              e.preventDefault()
              submit()
            }}
          >
            <textarea
              ref={inputRef}
              aria-label="群聊消息"
              placeholder="给房间发消息，输入 @ 唤醒成员…"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.nativeEvent.keyCode !== 229
                ) {
                  e.preventDefault()
                  submit()
                }
              }}
            />
            <div className="compose-controls">
              <div className="composer-tools">
                <div className="mention-wrap">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="提及成员"
                    aria-expanded={mention}
                    onClick={() => setMention(!mention)}
                  >
                    <Icon name="at" size={18} />
                  </button>
                  {mention && (
                    <div className="mention-menu">
                      {agents.map((a) => (
                        <button key={a} type="button" onClick={() => chooseMention(a)}>
                          <Avatar actor={a} small />@{actorNames[a]}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="配置任务权限范围"
                  onClick={() => setDialog('scopes')}
                >
                  <Icon name="settings" size={17} />
                </button>
              </div>
              <div className="send-controls">
                <small>Shift ↵ 换行</small>
                <button aria-label="发送消息" type="submit" className="submit-btn" disabled={!draft.trim()}>
                  <Icon name="arrow" size={17} />
                </button>
              </div>
            </div>
          </form>
          {notice && (
            <p role="alert" className="notice">
              {notice}
            </p>
          )}
        </div>
      </main>
      <aside className="inspector" aria-label="检视器">
        <Inspector
          room={room}
          event={visibleEvent}
          tab={tab}
          setTab={setTab}
          send={send}
          download={download}
          close={() => setSheet(null)}
        />
      </aside>
      <dialog
        ref={dialogRef}
        className="room-dialog"
        onCancel={() => setDialog(null)}
        onClose={() => setDialog(null)}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            const r = e.currentTarget.getBoundingClientRect()
            if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
              setDialog(null)
          }
        }}
        aria-labelledby="dialog-heading"
      >
        <div className="dialog-heading">
          <div>
            <h2 id="dialog-heading">{dialog === 'scopes' ? '任务权限范围' : '模拟剧本'}</h2>
            <p>
              {dialog === 'scopes'
                ? '选择新任务可直接执行的写入动作。高危操作仍需单独审批。'
                : room.paused
                  ? '请先解除全局暂停，再运行剧本。'
                  : active
                    ? '当前任务已占用房间。结束或中止后可运行新剧本。'
                    : '选择一项，开始本地模拟。'}
            </p>
          </div>
          <button className="icon-btn" onClick={() => setDialog(null)} aria-label="关闭对话框">
            <Icon name="close" />
          </button>
        </div>
        {dialog === 'scripts' ? (
          <>
            <details className="scene-scopes">
              <summary>
                <Icon name="settings" size={14} />
                本次任务权限范围
                <Icon name="chevron" size={12} />
              </summary>
              <fieldset disabled={active || room.paused}>{scopeInputs}</fieldset>
            </details>
            <div className="scenario-grid">
              {sceneList.map((s) => (
                <button key={s} data-scenario={s} disabled={active || room.paused} onClick={() => play(s)}>
                  <span className="scenario-icon">
                    <Icon name={scripts[s][0]} size={19} />
                  </span>
                  <span>
                    <b>{scenarios[s]}</b>
                    <small>{scripts[s][1]}</small>
                  </span>
                  <Icon name="right" size={13} />
                </button>
              ))}
            </div>
          </>
        ) : dialog === 'scopes' ? (
          <div className="scope-options">
            {scopeInputs}
            <button className="small-btn" onClick={() => setScopes(undefined)}>
              恢复剧本默认范围
            </button>
            <button className="welcome-run" onClick={() => setDialog(null)}>
              完成
            </button>
          </div>
        ) : null}
      </dialog>
    </div>
  )
}

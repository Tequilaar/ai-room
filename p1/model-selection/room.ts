import { deepFreeze } from '../local-ledger.ts'
// One local preview session. Only an explicit selection command can change a seat's choice.
export const agents = ['neon', 'claude', 'codex'] as const
export type Agent = (typeof agents)[number]
export const agentNames = { neon: 'Neon', claude: 'Claude', codex: 'Codex' } as const

export interface Choice {
  readonly id: string
  readonly model: string
  readonly tier: string
}

// Display fixtures, not a discovery result, provider model ID, or claim of account entitlement.
export const catalog: Record<Agent, readonly Choice[]> = {
  neon: [
    { id: 'neon-high', model: 'Gemini 4 Neon', tier: 'High' },
    { id: 'neon-medium', model: 'Gemini 4 Neon', tier: 'Medium' },
    { id: 'hydrogen-high', model: 'Gemini 4 Hydrogen', tier: 'High' },
  ],
  claude: [
    { id: 'opus-high', model: 'Claude Opus 5.5', tier: 'High' },
    { id: 'sonnet-medium', model: 'Claude Sonnet 4.6', tier: 'Medium' },
  ],
  codex: [
    { id: 'sol-medium', model: 'GPT-6.2 Sol', tier: 'Medium' },
    { id: 'astra-high', model: 'GPT-6.2 Astra', tier: 'High' },
  ],
}
export const choiceLabel = (choice: Choice) => choice.model + ' · ' + choice.tier

export const scenarioNames = {
  ready: '正常模拟', unavailable: '模型不可用', unsupported: '组合不受支持',
  unsafe: '安全条件未确认', quota: '额度耗尽',
} as const
export type Scenario = keyof typeof scenarioNames

export interface Entry {
  readonly seq: number
  readonly from: 'yan' | Agent
  readonly agent: Agent
  readonly kind: 'message' | 'blocked'
  readonly choice: Choice | null
  readonly text: string
}
export interface Snapshot {
  readonly version: 1
  readonly selections: Readonly<Record<Agent, Choice | null>>
  readonly scenarios: Readonly<Record<Agent, Scenario>>
  readonly entries: readonly Entry[]
}
export type Command =
  | { type: 'select'; agent: Agent; choiceId: string }
  | { type: 'scenario'; agent: Agent; scenario: Scenario }
  | { type: 'send'; agent: Agent; text: string; handoff?: Agent }
export interface RoomPort {
  export(): Snapshot
  subscribe(listener: () => void): () => void
  dispatch(command: Command): boolean
}

const storageKey = 'ai-room:p1:model-selection:v1'
const isAgent = (v: unknown): v is Agent => agents.some(agent => agent === v)
const isScenario = (v: unknown): v is Scenario => typeof v === 'string' && Object.hasOwn(scenarioNames, v)
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const hasText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
const isChoice = (v: unknown): v is Choice =>
  isObject(v) && hasText(v.id) && hasText(v.model) && hasText(v.tier)

function isEntry(value: unknown, index: number): value is Entry {
  return isObject(value) && value.seq === index + 1 && isAgent(value.agent) &&
    (value.from === 'yan' || isAgent(value.from)) && hasText(value.text) &&
    (value.kind === 'message' ? isChoice(value.choice) :
      value.kind === 'blocked' && (value.choice === null || isChoice(value.choice)))
}

function restore(raw: string | null): Snapshot {
  if (raw === null) return {
    version: 1, selections: { neon: null, claude: null, codex: null },
    scenarios: { neon: 'ready', claude: 'ready', codex: 'ready' }, entries: [],
  }
  const saved = JSON.parse(raw) as unknown
  if (isObject(saved) && saved.version === 1 && isObject(saved.selections) && isObject(saved.scenarios)) {
    const { selections, scenarios, entries } = saved
    // Keep retired choices and their labels. The send gate checks them against today's catalog.
    if (agents.every(agent => (selections[agent] === null || isChoice(selections[agent])) &&
        isScenario(scenarios[agent])) && Array.isArray(entries) && entries.every(isEntry)) {
      return saved as unknown as Snapshot
    }
  }
  throw new Error('无法还原已保存的模型选择或消息记录。原记录已保留。')
}

export function blockReason(state: Snapshot, agent: Agent): string | null {
  const choice = state.selections[agent]
  const seat = agentNames[agent]
  if (!choice) return '请先为 ' + seat + ' 选择模型与档位。'
  const supported = catalog[agent].some(candidate => candidate.id === choice.id &&
    candidate.model === choice.model && candidate.tier === choice.tier)
  if (!supported) return seat + ' 上次选择的组合已不受支持，请手动选择可用的模型与档位。'
  switch (state.scenarios[agent]) {
    case 'ready': return null
    case 'unavailable': return seat + ' 的所选模型当前不可用，派发已停止。'
    case 'unsupported': return seat + ' 的模型与档位组合不受支持，派发已停止。'
    case 'unsafe': return seat + ' 的本次派发型号、有效档位或套餐内渠道未确认，派发已停止。'
    case 'quota': return seat + ' 的额度已耗尽，已停发，未启用额外付费。'
  }
}

/** Purely local. Direct sends and handoffs resolve the recipient through the same gate. */
export function createRoomPort(storage: Pick<Storage, 'getItem' | 'setItem'>): RoomPort {
  let raw = storage.getItem(storageKey)
  let state = deepFreeze(restore(raw))
  const listeners = new Set<() => void>()

  function commit(next: Snapshot) {
    if (storage.getItem(storageKey) !== raw) throw new Error('选择记录已变化，请重新打开核对。')
    const serialized = JSON.stringify(next)
    storage.setItem(storageKey, serialized)
    raw = serialized
    state = deepFreeze(next)
    for (const listener of listeners) listener()
  }

  function delivery(agent: Agent, from: Entry['from'], text: string, seq: number): Entry {
    const reason = blockReason(state, agent)
    return { seq, from, agent, choice: state.selections[agent],
      kind: reason ? 'blocked' : 'message', text: reason ?? text }
  }

  return {
    export: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispatch(command) {
      const { agent } = command
      if (!isAgent(agent)) return false
      switch (command.type) {
        case 'select': {
          const choice = catalog[agent].find(item => item.id === command.choiceId)
          if (!choice) return false
          commit({ ...state, selections: { ...state.selections, [agent]: { ...choice } } })
          return true
        }
        case 'scenario':
          if (!isScenario(command.scenario)) return false
          commit({ ...state, scenarios: { ...state.scenarios, [agent]: command.scenario } })
          return true
        case 'send': {
          const { text, handoff } = command
          if (!hasText(text) || (handoff !== undefined && (!isAgent(handoff) || handoff === agent))) return false
          const direct = delivery(agent, 'yan', text, state.entries.length + 1)
          const entries = [...state.entries, direct]
          if (direct.kind === 'message' && handoff) {
            entries.push(delivery(handoff, agent, text, direct.seq + 1))
          }
          commit({ ...state, entries })
          return direct.kind === 'message'
        }
      }
    },
  }
}

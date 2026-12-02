// Scenes: a saved way of working, switched with ⌥⌘ + its one-character key. A scene says how the room answers
// (everyone at once, one after another, a relay, a review, or the small router), who takes part, each seat's
// part and persona, and optionally the model and effort of each seat.
const seats = ['neon', 'claude', 'codex']
export const sceneModes = Object.freeze({
  chat: '群聊 · 同时回',
  round: '群聊 · 依次回',
  relay: '接力',
  review: '评审',
  consensus: '商议 · 定稿后执行',
  route: '自动分派',
})
const plain = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x08\x0b-\x1f\x7f]/.test(value)
const distinctSeats = list => Array.isArray(list) && new Set(list).size === list.length && list.every(seat => seats.includes(seat))
export const validKey = key => key === '' || (typeof key === 'string' && /^[0-9a-z]$/.test(key))
const chatParts = { neon: '一起聊天', claude: '一起聊天', codex: '一起聊天' }

// A scene as it is stored and applied. Anything missing or malformed makes the whole scene invalid.
export function normalizeScene(scene) {
  if (!scene || typeof scene !== 'object' || Array.isArray(scene)) return null
  const { id, key = '', name, mode, members, order, parts, personas = {}, models = null } = scene
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(id) || !validKey(key) || !plain(name, 30) || !Object.hasOwn(sceneModes, mode)) return null
  if (!distinctSeats(members) || members.length < (mode === 'review' || mode === 'consensus' ? 2 : 1)) return null
  if (!distinctSeats(order) || order.length < 2) return null
  if (!parts || typeof parts !== 'object' || !seats.every(seat => plain(parts[seat], 200))) return null
  if (!personas || typeof personas !== 'object' || Object.entries(personas).some(([seat, text]) => !seats.includes(seat) || typeof text !== 'string' || text.length > 1000)) return null
  if (models !== null && (typeof models !== 'object' || Object.entries(models).some(([seat, choice]) => !seats.includes(seat) ||
      !plain(choice?.model, 160) || !plain(choice?.effort, 40)))) return null
  return {
    id, key, name: name.trim(), mode, members: [...members], order: [...order],
    parts: Object.fromEntries(seats.map(seat => [seat, parts[seat].trim()])),
    personas: Object.fromEntries(seats.map(seat => [seat, String(personas[seat] ?? '').trim()]).filter(([, text]) => text)),
    models: models ? Object.fromEntries(Object.entries(models).map(([seat, choice]) => [seat, { model: choice.model.trim(), effort: choice.effort.trim() }])) : null,
  }
}

// Talking a plan through until every seat agrees with it; Yan approves the settled plan before anything is done.
export const consensusScene = { id: 'consensus', key: 's', name: '商议 · 定稿后执行', mode: 'consensus', members: seats, order: ['neon', 'claude', 'codex'],
  parts: { neon: '一起商议', claude: '一起商议', codex: '一起商议' }, personas: {}, models: null }

// The scenes a new state folder starts with: two ways of chatting, the six hand-off presets, a review and the router.
export function builtinScenes(rolePresets) {
  const relays = Object.entries(rolePresets).map(([id, preset], i) => ({
    id, key: String(i + 3), name: preset.label, mode: 'relay', members: preset.order, order: preset.order, parts: preset.parts, personas: {}, models: null,
  }))
  return [
    { id: 'chat', key: '1', name: '群聊 · 同时回', mode: 'chat', members: seats, order: seats, parts: chatParts, personas: {}, models: null },
    { id: 'chat-turns', key: '2', name: '群聊 · 依次回', mode: 'round', members: seats, order: seats, parts: chatParts, personas: {}, models: null },
    ...relays,
    { id: 'review', key: '9', name: '评审', mode: 'review', members: seats, order: ['neon', 'claude', 'codex'], parts: chatParts, personas: {}, models: null },
    consensusScene,
    { id: 'route', key: '0', name: '自动分派', mode: 'route', members: seats, order: ['neon', 'claude', 'codex'], parts: rolePresets['plan-build-review'].parts, personas: {}, models: null },
  ].map(normalizeScene)
}

// A room that never switched scenes chats, everyone at once.
export const defaultScene = Object.freeze(normalizeScene({ id: 'chat', key: '1', name: '群聊 · 同时回', mode: 'chat', members: seats, order: seats, parts: chatParts, personas: {}, models: null }))

// A named set of models: the model and effort of each seat it lists.
export function normalizeCombo(combo) {
  if (!combo || typeof combo !== 'object' || typeof combo.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(combo.id) || !plain(combo.name, 30)) return null
  const models = combo.models
  if (!models || typeof models !== 'object' || !Object.keys(models).length || Object.entries(models).some(([seat, choice]) => !seats.includes(seat) ||
      !plain(choice?.model, 160) || !plain(choice?.effort, 40))) return null
  return { id: combo.id, name: combo.name.trim(), models: Object.fromEntries(Object.entries(models).map(([seat, choice]) => [seat, { model: choice.model.trim(), effort: choice.effort.trim() }])) }
}

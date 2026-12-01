// What a seat is actually sent. A single-seat question with nothing unread goes out as written.
// Otherwise the seat first gets the room lines it has not seen (everything recent for a new native
// session, only what happened since its last turn for a continued one). In a three-seat relay each
// seat is also told which part is its own, and receives what the earlier seats produced.
const seats = {
  neon: { name: '基米氖', part: '整理需求：把任务原文整理成清晰的要求清单，不要替后面的席位完成任务' },
  claude: { name: 'Claude', part: '执行：根据任务原文和前面整理出的要求，完成任务本身' },
  codex: { name: 'Codex', part: '验收：逐条核对前面的产物是否满足任务原文和要求，指出问题并给出结论' },
}
const nameOf = id => id === 'yan' ? 'Yan' : seats[id]?.name ?? id
const label = line => nameOf(line.author) + (line.to ? ' → ' + (line.to === 'relay' ? '三席接力' : '@' + nameOf(line.to)) : '')

function unread(context, fresh) {
  if (!context?.lines?.length) return null
  return [
    (fresh ? '以下是房间里最近的记录' : '以下是房间里在你上次发言之后的记录') + '（按时间顺序），供你了解上下文，不需要逐条回应：',
    ...(context.omitted > 0 ? ['（更早的 ' + context.omitted + ' 条已省略）'] : []),
    context.lines.map(line => '[' + label(line) + ']: ' + line.text).join('\n'),
  ].join('\n\n')
}

export const passInstruction = '你没有被单独点名。只在你能补充新东西时发言：回答还没人答好的问题、纠正错误、补上别人漏掉的要点，' +
  '或者 Yan 明显在问你。发言要简短，像群聊。如果没有要补充的，只回复 PASS（四个大写字母，不加任何其它内容）。不要为了附和而发言。'

export function compose({ seat, scope, text, handoffs = [], context, fresh = true }) {
  const earlier = handoffs.map(item => '【' + nameOf(item.seat) + ' 的产物】\n' + item.text).join('\n\n')
  const room = unread(context, fresh)
  const who = seats[seat] ? '你在 AI Room 群聊房间里，成员有 Yan（使用者）、基米氖、Claude、Codex。你是 ' + seats[seat].name + ' 席。' : null
  if (scope === 'round' && seats[seat]) {
    // A discussion round: Yan spoke to the room, and this seat decides whether it has anything to add.
    return [...(fresh ? [who] : []), ...(room ? [room] : []), 'Yan 刚在房间里说：\n' + text,
      ...(handoffs.length ? ['这一轮里其他席已经回应：\n' + handoffs.map(item => '[' + nameOf(item.seat) + ']: ' + item.text).join('\n')] : []),
      passInstruction].join('\n\n')
  }
  if (scope !== 'relay' || !seats[seat]) {
    if (!room) return earlier ? text + '\n\n以下是同一任务里前面席位交来的内容：\n\n' + earlier : text
    return [...(fresh && who ? [who] : []), room, '现在 Yan 点名你。请回复下面这条：', text,
      ...(earlier ? ['以下是同一任务里前面席位交来的内容：\n\n' + earlier] : [])].join('\n\n')
  }
  return [
    '这是 AI Room 里的一次三席接力：基米氖整理需求 → Claude 执行 → Codex 验收。',
    '你是其中的 ' + seats[seat].name + ' 席，负责' + seats[seat].part + '。只完成你这一席的部分。',
    ...(room ? [room] : []),
    '【任务原文】\n' + text,
    ...(earlier ? ['以下是前面席位交来的内容：\n\n' + earlier] : []),
  ].join('\n\n')
}

// What a seat is actually sent. A single-seat question with nothing unread goes out as written.
// Otherwise the seat first gets the room lines it has not seen (everything recent for a new native
// session, only what happened since its last turn for a continued one). In a three-seat relay each
// seat is also told which part is its own, and receives what the earlier seats produced.
const seats = {
  neon: { name: '基米氖', part: '整理需求：把任务原文整理成清晰的要求清单，不要替后面的席位完成任务' },
  claude: { name: 'Claude', part: '执行：根据任务原文和前面整理出的要求，完成任务本身' },
  codex: { name: 'Codex', part: '验收：逐条核对前面的产物是否满足任务原文和要求，指出问题并给出结论' },
}
// Display names Yan gave the seats, for the call being composed (compose is synchronous).
let given = null
const nameOf = id => id === 'yan' ? 'Yan' : given?.[id] ?? seats[id]?.name ?? id
const label = line => nameOf(line.author) + (line.to ? ' → ' + (line.to === 'relay' ? '三席接力' : '@' + nameOf(line.to)) : '')

function unread(context, fresh) {
  const summary = context?.summary?.text ? '房间摘要（由房间的记录员整理，覆盖到第 ' + context.summary.upTo + ' 条记录；更早的事都在这里面）：\n' + context.summary.text : null
  if (!context?.lines?.length) return summary
  return [
    ...(summary ? [summary] : []),
    (summary ? '以下是摘要之后的记录' : fresh ? '以下是房间里最近的记录' : '以下是房间里在你上次发言之后的记录') + '（按时间顺序），供你了解上下文，不需要逐条回应：',
    ...(context.omitted > 0 ? ['（更早的 ' + context.omitted + ' 条已省略）'] : []),
    context.lines.map(line => '[' + label(line) + ']: ' + line.text).join('\n'),
  ].join('\n\n')
}

// What a seat is told about its file access and about handing work to another seat.
export function accessNote(access) {
  // A seat whose web switch is on may look things up with its client's own search tool; commands never go online.
  const webOnly = '你可以用自带的网页搜索和网页读取工具查最新资料，用到时在回复里注明来源。'
  if (!access || access.level === 'text' || !access.workspace) return access?.web === true ? webOnly : null
  const folders = access.folders?.length ? access.folders : [access.workspace]
  const where = folders.length === 1 ? '工作文件夹 ' + folders[0]
    : '这几个工作文件夹（第一个是主文件夹）：' + folders.join('、')
  const net = access.web === true ? '命令不能联网；查资料用自带的网页搜索和网页读取工具，并在回复里注明来源。' : '不要访问网络。'
  if (access.level === 'ask') return '你可以读取' + where + ' 里的文件，也可以修改文件和运行命令，但每次改文件或运行命令前，房间会先请 Yan 批准；被拒绝时换个做法或说明原因。不要读取或改动这些文件夹以外的任何文件，' + net
  return access.level === 'read'
    ? '你可以读取' + where + ' 里的文件（只读），不要读取这些文件夹以外的文件，也不要修改任何文件。' + (access.web === true ? webOnly : '')
    : '你可以读取和修改' + where + ' 里的文件。不要读取或改动这些文件夹以外的任何文件，' + net + '完成后简要说明你改了哪些文件。'
}
export const mentionNote = '如果需要别的席位接手，可以在单独一行的开头写 @基米氖、@Claude 或 @Codex，后面写清楚请对方做什么，房间会把这一行转给对方。不需要时不要点名，也不要点名自己。' +
  '遇到需要大家一起商定方案的事，可以在单独一行的开头写 @大家，后面写清楚要商议什么，房间会让各席商议到定稿，再交给 Yan 批准。'

export const memoryNote = '有值得整个房间长期记住的决定、约定或规则时，可以在单独一行写“记住：”加一句话，房间会记下来。'
// The room's long-lived notes. A new session gets all of them; a continued one only those added since its last turn.
export function memorySection(memory) {
  if (!memory?.notes?.length) return null
  return (memory.fresh === false ? '房间记忆里新加了：\n' : '房间记忆（长期有效的决定和规则）：\n') +
    memory.notes.map(item => '- ' + item.note + '（' + nameOf(item.by) + '）').join('\n')
}

// Files Yan attached: text files are given here in full (up to a limit); images and PDFs the seat's client
// takes natively are marked as sent with the message; anything else is named with where it is.
export function attachmentSection(attachments) {
  if (!attachments?.length) return null
  const parts = attachments.map(item => {
    if (item.missing) return '- ' + item.name + '（文件已不在了）'
    if (item.sent) return '- ' + item.name + '（' + (item.image ? '图片' : 'PDF') + '，已随这条消息一起发给你）'
    if (item.view) return '- ' + item.name + '（' + item.kind + '，放在 ' + item.view + '。消息里只能带文字，请用 view_file 打开这个路径来看；这一轮允许你打开它）'
    if (typeof item.text === 'string') return '【附件：' + (item.ref ?? item.name) + '】\n```\n' + item.text + '\n```' + (item.truncated ? '\n（文件较长，只附了开头部分）' : '')
    return '- ' + item.name + '（' + (item.image ? '图片' : '文件') + '，你这里看不到内容；保存在 ' + item.path + '）'
  })
  return 'Yan 附上了这些文件：\n' + parts.join('\n')
}
export const planInstruction = 'Yan 要先看计划：这一轮只写计划，不要动手改文件或运行命令。写清楚要做哪些步骤、会改哪些文件、有什么风险或需要 Yan 决定的地方。Yan 批准后才会让你执行。'
export const revisedNote = original => '（这是 Yan 改写后的版本，以它为准；之前对旧版本的回复作废。旧版本是：' + original + '）'

export const chatInstruction = '这是群聊，其他席位也在同时回答，你看不到他们的回答。像群聊一样自然、简短地回应，不要套用任务或报告的格式，也不要替别人回答。' +
  'Yan 打招呼或问大家时，你也回应一句；只有确实没什么可说时，才只回复 PASS（四个大写字母）。'

export const passInstruction = '你没有被单独点名。只在你能补充新东西时发言：回答还没人答好的问题、纠正错误、补上别人漏掉的要点，' +
  '或者 Yan 明显在问你。发言要简短，像群聊。如果没有要补充的，只回复 PASS（四个大写字母，不加任何其它内容）。不要为了附和而发言。'

export function compose(input) {
  given = input?.names && typeof input.names === 'object' ? input.names : null
  try {
    const extra = [input?.revised?.text ? revisedNote(input.revised.text) : null].filter(Boolean)
    const files = attachmentSection(input?.attachments)
    const plan = input?.plan ? planInstruction : null
    let body = composeBody({ ...input, text: [input?.text ?? '', ...extra].join('\n\n') })
    body = [body, files, plan].filter(Boolean).join('\n\n')
    // A persona Yan set for this seat in the current scene; a new session hears it first.
    const persona = typeof input?.persona === 'string' ? input.persona.trim() : ''
    return persona && input.fresh !== false ? '你在这个房间里的人设：\n' + persona + '\n\n' + body : body
  } finally { given = null }
}

function composeBody({ seat, scope, text, handoffs = [], context, fresh = true, access, mentions = false, askedBy, roles, memory, review }) {
  const earlier = handoffs.map(item => '【' + nameOf(item.seat) + ' 的产物】\n' + item.text).join('\n\n')
  const recalled = memorySection(memory)
  const room = [recalled, unread(context, fresh)].filter(Boolean).join('\n\n') || null
  const notes = [accessNote(access), mentions && scope !== 'relay' ? mentionNote : null, memory && memory.fresh !== false ? memoryNote : null].filter(Boolean)
  const who = seats[seat] ? '你在 AI Room 群聊房间里，成员有 Yan（使用者）、' + ['neon', 'claude', 'codex'].map(nameOf).join('、') + '。你是 ' + nameOf(seat) + ' 席。' : null
  if (scope === 'review' && seats[seat]) {
    // A review round: answer alone, then judge anonymous answers, then (the chair) combine them.
    const stage = review?.stage ?? 'answer'
    const material = items => items.map(item => '【' + item.label + '】\n' + item.text).join('\n\n')
    const answers = handoffs.filter(item => item.part === 'answer')
    const reviews = handoffs.filter(item => item.part === 'review')
    const lead = stage === 'answer'
      ? '这是 AI Room 的一次评审：几位成员会各自独立回答同一个问题，彼此看不到对方的回答；之后大家匿名互评，最后由主席汇总。请给出你自己的完整回答。'
      : stage === 'judge'
        ? '这是评审的第二步。下面是几位成员对同一个问题的匿名回答（可能包括你自己的）。请逐一评价它们的准确性、完整性和见解，指出具体错误；不要猜测作者。最后单独一行写出从好到差的排名，格式如：排名：B > A > C。'
        : '这是评审的最后一步，你是主席。下面是几份匿名回答和成员们的匿名评审。请综合出一个最终答复：采纳站得住的内容，纠正评审指出的错误；最后用一两句话说明主要采纳了哪些方案的哪些部分。'
    return [...(fresh ? [who] : []), lead, ...notes, ...(room ? [room] : []), '【问题】\n' + text,
      ...(answers.length ? ['以下是各方案：\n\n' + material(answers)] : []),
      ...(reviews.length ? ['以下是各份评审：\n\n' + material(reviews)] : [])].join('\n\n')
  }
  if (scope === 'consensus' && seats[seat]) {
    // Talking a plan through: the seats speak in turn until everyone agrees with the same plan. Nothing is done yet.
    const plan = handoffs.find(item => item.part === 'plan')
    const said = handoffs.filter(item => item.part === 'said')
    const lead = '这是 AI Room 里的一次“商议”（第 ' + (review?.round ?? 1) + ' 轮，最多 ' + (review?.max ?? 4) + ' 轮）：成员轮流发言，直到每个人都对同一份方案表示同意，方案才算定稿；定稿后由 Yan 批准再执行。' +
      '现在只商议：可以读文件核对事实，不要修改文件，也不要运行会改动东西的命令。'
    const rules = ['发言规则：',
      '1. 还没有方案，或者你认为当前方案有必须改的地方：给出一份完整的新方案，写在单独一行的“【方案】”和单独一行的“【方案结束】”之间（要完整，大家以最新这一份为准），再用几句话说明改了什么、为什么；最后单独一行写“立场：修改”。',
      '2. 你同意当前最新的方案、没有必须改的地方：不要重复方案，用一两句话说明理由，最后单独一行写“立场：同意”。措辞上的偏好不算必须改。',
      '3. 就事论事，给出具体的问题和依据；不要为了附和而同意，也不要为了显得有用而反对。别人指出的问题有道理就采纳。'].join('\n')
    return [...(fresh ? [who] : []), lead, rules, ...notes, ...(room ? [room] : []), '【要商议的事】\n' + text,
      plan ? '【当前方案（' + nameOf(plan.seat) + ' 提出' + (plan.seat === seat ? '，也就是你' : '') + '）】\n' + plan.text +
        (plan.seat === seat ? '\n\n（这份方案是你提出的：别人提了修改意见时，要么采纳并给出新的完整方案，要么说明为什么不改。）' : '')
        : '现在还没有方案：请你先提出第一版完整方案。',
      ...(said.length ? ['【这份方案提出之后的发言】\n' + said.map(item => '[' + nameOf(item.seat) + ']: ' + item.text).join('\n\n')] : [])].join('\n\n')
  }
  if (scope === 'chat' && seats[seat]) {
    // A simultaneous chat: everyone answers at once, nobody sees the others' answers.
    return [...(fresh ? [who] : []), ...(room ? [room] : []), 'Yan 在群里说：\n' + text, ...notes, chatInstruction].join('\n\n')
  }
  if (scope === 'round' && seats[seat]) {
    // A discussion round: Yan spoke to the room, and this seat decides whether it has anything to add.
    return [...(fresh ? [who] : []), ...(room ? [room] : []), 'Yan 刚在房间里说：\n' + text,
      ...(handoffs.length ? ['这一轮里其他席已经回应：\n' + handoffs.map(item => '[' + nameOf(item.seat) + ']: ' + item.text).join('\n')] : []),
      ...notes, passInstruction].join('\n\n')
  }
  if (scope !== 'relay' || !seats[seat]) {
    if (!room && !notes.length && !askedBy) return earlier ? text + '\n\n以下是同一任务里前面席位交来的内容：\n\n' + earlier : text
    return [...(fresh && who ? [who] : []), ...(room ? [room] : []), ...notes,
      '现在 ' + nameOf(askedBy ?? 'yan') + ' 点名你。请回复下面这条：', text,
      ...(earlier ? ['以下是同一任务里前面席位交来的内容：\n\n' + earlier] : [])].join('\n\n')
  }
  // The room's current roles decide the order and each seat's part; the built-in ones are the default.
  const order = roles?.order ?? ['neon', 'claude', 'codex']
  const part = name => roles?.parts?.[name] ?? seats[name].part
  return [
    '这是 AI Room 里的一次接力：' + order.map(name => nameOf(name) + '（' + part(name).split('：')[0] + '）').join(' → ') + '。',
    '你是其中的 ' + nameOf(seat) + ' 席，负责' + part(seat) + '。只完成你这一席的部分；职责只是分工参考，不必套固定的格式。',
    order[0] === seat
      ? '如果【任务原文】只是打招呼、闲聊或简单确认，并不需要分工完成，就像聊天一样自然、简短地回应，并在最后单独一行写“（无需接力）”，接力就到此为止。'
      : '如果前面的人已经说清楚、你没有要补充的，只回复 PASS（四个大写字母）。',
    ...notes,
    ...(room ? [room] : []),
    '【任务原文】\n' + text,
    ...(earlier ? ['以下是前面席位交来的内容：\n\n' + earlier] : []),
  ].join('\n\n')
}

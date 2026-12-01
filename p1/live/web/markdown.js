// A small Markdown reader for the seats' replies. It produces plain data and builds DOM nodes with
// textContent only: no HTML from a reply is ever interpreted, and links open only for http(s) URLs.

const blank = line => !line.trim()
const fence = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/
const heading = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const rule = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/
const quote = /^ {0,3}>\s?/
const item = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const tableRule = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/
const startsBlock = (line, next) => fence.test(line) || heading.test(line) || rule.test(line) || quote.test(line) || item.test(line) ||
  (line.includes('|') && next !== undefined && tableRule.test(next))

function cells(line) {
  let text = line.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1)
  return text.split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'))
}

const inlinePattern = new RegExp([
  '(`+)([\\s\\S]*?[^`])\\1(?!`)', // code
  '\\*\\*(?=\\S)([\\s\\S]*?\\S)\\*\\*', // strong
  '__(?=\\S)([\\s\\S]*?\\S)__(?![\\w])', // strong
  '~~(?=\\S)([\\s\\S]*?\\S)~~', // strikethrough
  '\\*(?=[^\\s*])([^*\\n]*?[^\\s*])\\*', // emphasis
  '(?<![\\w])_(?=[^\\s_])([^_\\n]*?[^\\s_])_(?![\\w])', // emphasis
  '\\[([^\\]\\n]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)', // link
  '(https?:\\/\\/[^\\s<>()（）「」，。]+[^\\s<>()（）「」，。.,;:!?])', // bare URL
].join('|'), 'g')

export function parseInline(text) {
  const out = []
  const push = node => {
    if (node.type === 'text' && out.at(-1)?.type === 'text') out.at(-1).text += node.text
    else out.push(node)
  }
  const plain = value => {
    const parts = value.split('\n')
    parts.forEach((part, i) => {
      if (i) out.push({ type: 'br' })
      if (part) push({ type: 'text', text: part })
    })
  }
  let last = 0
  for (const match of text.matchAll(inlinePattern)) {
    plain(text.slice(last, match.index))
    const [, ticks, code, strong1, strong2, del, em1, em2, label, href, url] = match
    if (ticks) push({ type: 'code', text: code.replace(/^ (.*) $/s, '$1') })
    else if (strong1 ?? strong2) push({ type: 'strong', children: parseInline(strong1 ?? strong2) })
    else if (del) push({ type: 'del', children: parseInline(del) })
    else if (em1 ?? em2) push({ type: 'em', children: parseInline(em1 ?? em2) })
    else if (label) push({ type: 'link', href, children: parseInline(label) })
    else push({ type: 'link', href: url, children: [{ type: 'text', text: url }] })
    last = match.index + match[0].length
  }
  plain(text.slice(last))
  return out
}

export function parseMarkdown(source, depth = 0) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (blank(line)) { i++; continue }
    let match
    if ((match = fence.exec(line))) {
      const body = []
      i++
      while (i < lines.length && !new RegExp('^ {0,3}' + match[1][0] + '{' + match[1].length + ',}\\s*$').test(lines[i])) body.push(lines[i++])
      i++
      blocks.push({ type: 'code', lang: match[2] || '', text: body.join('\n') })
    } else if ((match = heading.exec(line))) {
      blocks.push({ type: 'heading', level: match[1].length, inline: parseInline(match[2]) })
      i++
    } else if (rule.test(line)) {
      blocks.push({ type: 'hr' })
      i++
    } else if (quote.test(line)) {
      const body = []
      while (i < lines.length && !blank(lines[i]) && (quote.test(lines[i]) || !startsBlock(lines[i], lines[i + 1]))) body.push(lines[i++].replace(quote, ''))
      blocks.push({ type: 'quote', children: depth < 8 ? parseMarkdown(body.join('\n'), depth + 1) : [{ type: 'paragraph', inline: parseInline(body.join('\n')) }] })
    } else if (line.includes('|') && i + 1 < lines.length && tableRule.test(lines[i + 1])) {
      const head = cells(line)
      const align = cells(lines[i + 1]).map(cell => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : cell.startsWith(':') ? 'left' : '')
      i += 2
      const rows = []
      while (i < lines.length && !blank(lines[i]) && lines[i].includes('|')) rows.push(cells(lines[i++]))
      blocks.push({ type: 'table', align, head: head.map(parseInline),
        rows: rows.map(row => head.map((_, c) => parseInline(row[c] ?? ''))) })
    } else if ((match = item.exec(line))) {
      const indent = match[1].length
      const ordered = /\d/.test(match[2])
      const items = []
      while (i < lines.length) {
        const current = item.exec(lines[i])
        if (!current || current[1].length !== indent || /\d/.test(current[2]) !== ordered) break
        const body = [current[3]]
        i++
        // Lines indented beyond the marker belong to this item, including nested lists and lazy continuations.
        while (i < lines.length) {
          const next = lines[i]
          if (blank(next)) {
            if (i + 1 < lines.length && /^\s+/.test(lines[i + 1]) && (lines[i + 1].match(/^\s*/)[0].length > indent)) { body.push(''); i++; continue }
            break
          }
          const nested = item.exec(next)
          if (nested && nested[1].length <= indent) break
          if (!nested && !/^\s/.test(next) && startsBlock(next, lines[i + 1])) break
          body.push(next.replace(new RegExp('^\\s{0,' + (indent + 4) + '}'), ''))
          i++
        }
        const children = depth < 8 ? parseMarkdown(body.join('\n'), depth + 1) : [{ type: 'paragraph', inline: parseInline(body.join('\n')) }]
        items.push(children)
      }
      blocks.push({ type: 'list', ordered, start: ordered ? parseInt(match[2], 10) : 1, items })
    } else {
      const body = []
      while (i < lines.length && !blank(lines[i]) && !(body.length && startsBlock(lines[i], lines[i + 1]))) body.push(lines[i++])
      blocks.push({ type: 'paragraph', inline: parseInline(body.join('\n')) })
    }
  }
  return blocks
}

// DOM construction with textContent only.
function inlineNodes(doc, nodes, parent) {
  for (const node of nodes) {
    if (node.type === 'text') parent.append(doc.createTextNode(node.text))
    else if (node.type === 'br') parent.append(doc.createElement('br'))
    else if (node.type === 'code') { const el = doc.createElement('code'); el.textContent = node.text; parent.append(el) }
    else if (node.type === 'link') {
      const el = doc.createElement('a')
      el.href = node.href
      el.target = '_blank'
      el.rel = 'noopener noreferrer'
      inlineNodes(doc, node.children, el)
      parent.append(el)
    } else {
      const el = doc.createElement({ strong: 'strong', em: 'em', del: 'del' }[node.type])
      inlineNodes(doc, node.children, el)
      parent.append(el)
    }
  }
  return parent
}

function blockNodes(doc, blocks, parent) {
  for (const block of blocks) {
    let el
    if (block.type === 'paragraph') el = inlineNodes(doc, block.inline, doc.createElement('p'))
    else if (block.type === 'heading') {
      el = inlineNodes(doc, block.inline, doc.createElement('p'))
      el.className = 'md-h md-h' + block.level
    } else if (block.type === 'hr') el = doc.createElement('hr')
    else if (block.type === 'code') {
      el = doc.createElement('pre')
      const code = doc.createElement('code')
      code.textContent = block.text
      if (block.lang) code.dataset.lang = block.lang
      el.append(code)
    } else if (block.type === 'quote') el = blockNodes(doc, block.children, doc.createElement('blockquote'))
    else if (block.type === 'list') {
      el = doc.createElement(block.ordered ? 'ol' : 'ul')
      if (block.ordered && block.start !== 1) el.start = block.start
      for (const children of block.items) {
        const li = doc.createElement('li')
        // A one-paragraph item is shown inline, as a tight list.
        if (children.length === 1 && children[0].type === 'paragraph') inlineNodes(doc, children[0].inline, li)
        else blockNodes(doc, children, li)
        el.append(li)
      }
    } else if (block.type === 'table') {
      el = doc.createElement('div')
      el.className = 'md-table'
      const table = doc.createElement('table')
      const head = doc.createElement('thead')
      const headRow = doc.createElement('tr')
      block.head.forEach((cell, c) => {
        const th = inlineNodes(doc, cell, doc.createElement('th'))
        if (block.align[c]) th.style.textAlign = block.align[c]
        headRow.append(th)
      })
      head.append(headRow)
      const body = doc.createElement('tbody')
      for (const row of block.rows) {
        const tr = doc.createElement('tr')
        row.forEach((cell, c) => {
          const td = inlineNodes(doc, cell, doc.createElement('td'))
          if (block.align[c]) td.style.textAlign = block.align[c]
          tr.append(td)
        })
        body.append(tr)
      }
      table.append(head, body)
      el.append(table)
    }
    if (el) parent.append(el)
  }
  return parent
}

export function renderMarkdown(doc, text) {
  return blockNodes(doc, parseMarkdown(text), doc.createDocumentFragment())
}

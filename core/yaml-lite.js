// yaml-lite.js — 面向本插件配置块（2 空格缩进的 block mapping / sequence）的轻量 YAML 读写器
// 仅使用纯 JS 实现，不引用任何第三方包。支持：块映射、块序列（含与父键同缩进的序列写法）、
// 双/单引号字符串、布尔/空值/有限十进制数、行内注释与空行、简单 flow 数组/对象（如 [a, b]）。

const NUM_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/
const NUM_LIKE_RE = /^(?:-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|[-+]?0\d+|[-+]?\.(?:inf|Inf|INF)|\.?(?:nan|NaN|NAN))$/
const BOOL_NULL_RE = /^(?:true|false|null|~|yes|no|on|off)$/i

function parseKey(raw) {
  const s = raw.trim()
  if (s === '') return ''
  if (s[0] === '"') {
    try { return String(JSON.parse(s)) } catch { return s.slice(1, -1) }
  }
  if (s[0] === "'") return s.slice(1, -1).replace(/''/g, "'")
  return s
}

function stripInlineComment(s) {
  let dq = false
  let sq = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (dq) {
      if (ch === '\\') { i++; continue }
      if (ch === '"') dq = false
    } else if (sq) {
      if (ch === "'") sq = false
    } else {
      if (ch === '"') dq = true
      else if (ch === "'") sq = true
      else if (ch === '#' && i > 0 && s[i - 1] === ' ') return s.slice(0, i).trimEnd()
    }
  }
  return s.trimEnd()
}

function splitFlowList(inner) {
  const parts = []
  let depth = 0
  let dq = false
  let sq = false
  let start = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (dq) {
      if (ch === '\\') { i++; continue }
      if (ch === '"') dq = false
      continue
    }
    if (sq) {
      if (ch === "'") sq = false
      continue
    }
    if (ch === '"') { dq = true; continue }
    if (ch === "'") { sq = true; continue }
    if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') depth--
    else if (ch === ',' && depth === 0) { parts.push(inner.slice(start, i)); start = i + 1 }
  }
  if (inner.slice(start).trim() !== '') parts.push(inner.slice(start))
  return parts
}

function findTopColon(s) {
  let dq = false
  let sq = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (dq) {
      if (ch === '\\') { i++; continue }
      if (ch === '"') dq = false
      continue
    }
    if (sq) {
      if (ch === "'") sq = false
      continue
    }
    if (ch === '"') { dq = true; continue }
    if (ch === "'") { sq = true; continue }
    if (ch === ':' && (i + 1 === s.length || s[i + 1] === ' ')) return i
  }
  return -1
}

export function parseScalar(raw) {
  const s = raw.trim()
  if (s === '') return null
  if (s[0] === '"') {
    try { return JSON.parse(s) } catch {
      const inner = s.slice(1, -1).replace(/\\U([0-9a-fA-F]{8})/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
      try { return JSON.parse(`"${inner.replace(/"/g, '\\"')}"`) } catch { return inner }
    }
  }
  if (s[0] === "'") return s.slice(1, -1).replace(/''/g, "'")
  if (s[0] === '[' && s.endsWith(']')) return splitFlowList(s.slice(1, -1)).map(parseScalar)
  if (s[0] === '{' && s.endsWith('}')) {
    const out = {}
    for (const part of splitFlowList(s.slice(1, -1))) {
      const ci = findTopColon(part)
      if (ci < 0) continue
      out[parseKey(part.slice(0, ci))] = parseScalar(part.slice(ci + 1))
    }
    return out
  }
  if (NUM_RE.test(s)) return Number(s)
  if (BOOL_NULL_RE.test(s)) {
    const low = s.toLowerCase()
    if (low === 'true' || low === 'yes' || low === 'on') return true
    if (low === 'false' || low === 'no' || low === 'off') return false
    return null
  }
  return s
}

function prepareLines(text) {
  const rawLines = String(text).replace(/\r\n/g, '\n').split('\n')
  const items = []
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]
    if (/^\s*#/.test(raw) || raw.trim() === '') continue
    if (/^\s*\t/.test(raw)) throw new Error(`YAML line ${i + 1}: tab indentation is not supported`)
    const indent = raw.length - raw.trimStart().length
    items.push({ indent, text: stripInlineComment(raw.slice(indent)), lineNo: i + 1 })
  }
  return items
}

function parseNode(items, state, indent) {
  const first = items[state.i]
  if (!first) return null
  const isSeq = first.text === '-' || first.text.startsWith('- ')
  if (isSeq) {
    const arr = []
    while (state.i < items.length) {
      const cur = items[state.i]
      if (cur.indent !== indent || !(cur.text === '-' || cur.text.startsWith('- '))) break
      const rest = cur.text === '-' ? '' : cur.text.slice(2).trimStart()
      if (rest === '') {
        state.i++
        if (state.i < items.length && items[state.i].indent > indent) arr.push(parseNode(items, state, items[state.i].indent))
        else arr.push(null)
      } else if (rest === '-' || rest.startsWith('- ')) {
        // 嵌套块序列："- - []"
        const subIndent = indent + 2
        items[state.i] = { indent: subIndent, text: rest, lineNo: cur.lineNo }
        arr.push(parseNode(items, state, subIndent))
      } else if (findTopColon(rest) > 0) {
        // "- name: foo" —— 映射序列项，后续同级属性缩进为 indent + 2
        const subIndent = indent + 2
        const obj = {}
        const ci = findTopColon(rest)
        const key = parseKey(rest.slice(0, ci))
        const valRaw = rest.slice(ci + 1).trim()
        state.i++
        if (valRaw === '') {
          if (state.i < items.length && items[state.i].indent > subIndent) obj[key] = parseNode(items, state, items[state.i].indent)
          else if (state.i < items.length && items[state.i].indent === subIndent && (items[state.i].text === '-' || items[state.i].text.startsWith('- '))) obj[key] = parseNode(items, state, subIndent)
          else obj[key] = null
        } else {
          obj[key] = parseScalar(valRaw)
        }
        while (state.i < items.length && items[state.i].indent === subIndent && !(items[state.i].text === '-' || items[state.i].text.startsWith('- '))) {
          parseMapEntries(items, state, subIndent, obj)
        }
        arr.push(obj)
      } else {
        arr.push(parseScalar(rest))
        state.i++
      }
    }
    return arr
  }
  const obj = {}
  while (state.i < items.length && items[state.i].indent === indent && !(items[state.i].text === '-' || items[state.i].text.startsWith('- '))) {
    parseMapEntries(items, state, indent, obj)
  }
  return obj
}

function parseMapEntries(items, state, indent, obj) {
  const cur = items[state.i]
  const ci = findTopColon(cur.text)
  if (ci < 0) { state.i++; return }
  const key = parseKey(cur.text.slice(0, ci))
  const valRaw = cur.text.slice(ci + 1).trim()
  state.i++
  if (valRaw === '') {
    if (state.i < items.length && items[state.i].indent > indent) obj[key] = parseNode(items, state, items[state.i].indent)
    else if (state.i < items.length && items[state.i].indent === indent && (items[state.i].text === '-' || items[state.i].text.startsWith('- '))) obj[key] = parseNode(items, state, indent)
    else obj[key] = null
  } else {
    obj[key] = parseScalar(valRaw)
  }
}

export function parseYaml(text) {
  const items = prepareLines(text)
  if (!items.length) return {}
  const state = { i: 0 }
  return parseNode(items, state, items[0].indent)
}

export function quoteYamlScalar(v) {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'boolean' || typeof v === 'number') return String(v)
  const s = String(v)
  const unsafe =
    s === '' ||
    /^\s|\s$/.test(s) ||
    /^[!&*?|>%@"'#`\-{[\]]/.test(s) ||
    /: /.test(s) ||
    / #$/.test(s) ||
    s.includes(' #') ||
    s.includes('\n') ||
    s.endsWith(':') ||
    BOOL_NULL_RE.test(s) ||
    NUM_RE.test(s) ||
    NUM_LIKE_RE.test(s)
  return unsafe ? JSON.stringify(s) : s
}

export function stringifyYaml(value, indent = 0) {
  const pad = ' '.repeat(indent)
  const lines = []
  if (Array.isArray(value)) {
    if (!value.length) return [`${pad}[]`]
    for (const item of value) {
      if (item !== null && typeof item === 'object') {
        const sub = stringifyYaml(item, indent + 2)
        if (!sub.length) {
          lines.push(`${pad}- {}`)
        } else {
          const head = sub[0].slice(indent + 2)
          lines.push(`${pad}- ${head}`, ...sub.slice(1))
        }
      } else {
        lines.push(`${pad}- ${quoteYamlScalar(item)}`)
      }
    }
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue
      const kOut = quoteYamlScalar(k)
      if (v !== null && typeof v === 'object' && (Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0)) {
        lines.push(`${pad}${kOut}:`, ...stringifyYaml(v, indent + 2).map((l) => l))
      } else if (Array.isArray(v)) {
        lines.push(`${pad}${kOut}: []`)
      } else if (v !== null && typeof v === 'object') {
        lines.push(`${pad}${kOut}: {}`)
      } else {
        lines.push(`${pad}${kOut}: ${quoteYamlScalar(v)}`)
      }
    }
  }
  return lines
}

/**
 * 替换 YAML 文本中某个顶层键下指定子键（或整个顶层键）所在的缩进块，保留文件其余部分
 * （含注释、原样未引号的 Windows 路径、bcrypt 哈希等）一字不动。
 */
export function replaceYamlBlock(text, topKey, subKey, newValue) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n')
  const findHeader = (from, re) => {
    for (let i = from; i < lines.length; i++) {
      const l = lines[i]
      if (l.trim() === '' || l.trimStart().startsWith('#')) continue
      if (re.test ? re.test(l) : re(l)) return i
    }
    return -1
  }
  const isTopHeader = (l, key) => l === `${key}:` || l.startsWith(`${key}:`)
  const topIdx = findHeader(0, (l) => /^[^ \t#][^:]*:/.test(l) && isTopHeader(l, topKey))
  let targetIdx = -1
  let baseIndent = 2
  if (subKey === null) {
    targetIdx = topIdx
    baseIndent = 0
  } else if (topIdx >= 0) {
    targetIdx = findHeader(topIdx + 1, (l) => /^\s{2,}/.test(l) && l.trimStart().startsWith(`${subKey}:`) && (l.length - l.trimStart().length) === 2)
    baseIndent = 2
  }
  const blockValue = subKey === null && newValue !== null && topKey
    ? { [topKey]: newValue }
    : newValue
  const newLines = blockValue === null
    ? []
    : stringifyYaml(subKey === null ? blockValue : { [subKey]: newValue }, baseIndent)

  if (targetIdx < 0) {
    if (topIdx < 0 || subKey === null) {
      return [...lines, ...(lines[lines.length - 1] === '' ? [] : ['']), ...newLines].join('\n')
    }
    // 在 topKey 块末尾追加子块
    let end = topIdx + 1
    while (end < lines.length && (lines[end].trim() === '' || /^\s+/.test(lines[end]))) end++
    const out = [...lines.slice(0, end), ...newLines, ...lines.slice(end)]
    return out.join('\n')
  }
  let end = targetIdx + 1
  const indentOf = (l) => l.length - l.trimStart().length
  while (end < lines.length) {
    const l = lines[end]
    if (l.trim() === '' || l.trimStart().startsWith('#')) { end++; continue }
    if (indentOf(l) <= baseIndent) break
    end++
  }
  // 末尾空行归位（避免留下多余空行）
  let cleanEnd = end
  while (cleanEnd - 1 > targetIdx && lines[cleanEnd - 1].trim() === '') cleanEnd--
  const out = [...lines.slice(0, targetIdx), ...newLines, ...lines.slice(cleanEnd)]
  return out.join('\n')
}

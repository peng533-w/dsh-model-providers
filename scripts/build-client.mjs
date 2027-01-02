#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const SRC_DIR = join(ROOT, 'client-src')
const OUT_FILE = join(ROOT, 'client.js')
const PKG_FILE = join(ROOT, 'package.json')

const VERIFY = process.argv.includes('--verify')

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete',
  'new', 'instanceof', 'else', 'do', 'yield', 'await', 'export', 'default',
])

function isIdentStart (ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
}

function isIdentPart (ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

/**
 * Lexically safe JS slimming:
 * - Preserves strings ('...', "..."), template literals (`...` with nested `${...}`),
 *   and regex literals (/.../).
 * - Strips full-line `//` comments, standalone `/* ... *\/` block comments (including multi-line),
 *   blank lines, and leading/trailing whitespace outside template literals.
 * - Keeps the multiline `TESTING_PROVIDERS` block and `module.exports` verbatim.
 */
function slimClientSource (raw) {
  const src = raw.replace(/\r\n/g, '\n')
  const n = src.length
  const out = []

  // Stack of nested template/expression frames: { type: 'template' } | { type: 'expr', depth: number }
  const states = []
  const topState = () => (states.length > 0 ? states[states.length - 1] : null)
  const inTemplateText = () => topState()?.type === 'template'
  let inSingle = false
  let inDouble = false
  let inRegex = false
  let inRegexClass = false
  let inBlockComment = false
  let inLineComment = false
  let canStartRegex = true
  let lineStart = true
  let curLine = ''
  let curLineStartedInTemplate = false
  let curLineWasVerbatim = false

  function flushLine () {
    if (curLineStartedInTemplate) {
      out.push(curLine)
    } else if (curLineWasVerbatim) {
      out.push(curLine)
    } else {
      const trimmed = curLine.trim()
      if (trimmed.length > 0) {
        out.push(trimmed)
      }
    }
    curLine = ''
    lineStart = true
    curLineStartedInTemplate = inTemplateText()
    curLineWasVerbatim = false
  }

  // Track if we are inside `const TESTING_PROVIDERS = new Set([...])`
  let inTestingSet = false

  let i = 0
  while (i < n) {
    const ch = src[i]
    const next = i + 1 < n ? src[i + 1] : ''

    if (lineStart) {
      // Detect Testing providers block start/end when at JS code level
      if (!inTemplateText() && !inSingle && !inDouble && !inRegex && !inBlockComment && !inLineComment) {
        const nl = src.indexOf('\n', i)
        const fullLine = nl === -1 ? src.slice(i) : src.slice(i, nl)
        if (fullLine.includes('const TESTING_PROVIDERS = new Set([')) {
          inTestingSet = true
        }
        if (inTestingSet) {
          curLine = fullLine
          curLineWasVerbatim = true
          if (fullLine.includes('])')) inTestingSet = false
          i = nl === -1 ? n : nl + 1
          flushLine()
          continue
        }
      }
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i += 2
        continue
      }
      if (ch === '\n') {
        flushLine()
      }
      i += 1
      continue
    }

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false
        flushLine()
      }
      i += 1
      continue
    }

    if (inSingle) {
      curLine += ch
      if (ch === '\\' && next) {
        curLine += next
        i += 2
        continue
      }
      if (ch === "'") inSingle = false
      else if (ch === '\n') flushLine()
      lineStart = false
      i += 1
      continue
    }

    if (inDouble) {
      curLine += ch
      if (ch === '\\' && next) {
        curLine += next
        i += 2
        continue
      }
      if (ch === '"') inDouble = false
      else if (ch === '\n') flushLine()
      lineStart = false
      i += 1
      continue
    }

    if (inRegex) {
      curLine += ch
      if (ch === '\\' && next) {
        curLine += next
        i += 2
        continue
      }
      if (ch === '[') inRegexClass = true
      else if (ch === ']') inRegexClass = false
      else if (ch === '/' && !inRegexClass) {
        inRegex = false
        canStartRegex = false
      } else if (ch === '\n') {
        inRegex = false
        inRegexClass = false
        flushLine()
      }
      lineStart = false
      i += 1
      continue
    }

    // Template literal raw text mode
    if (inTemplateText()) {
      if (ch === '\\' && next) {
        curLine += ch + next
        lineStart = false
        i += 2
        continue
      }
      if (ch === '`') {
        curLine += ch
        states.pop()
        canStartRegex = false
        lineStart = false
        i += 1
        continue
      }
      if (ch === '$' && next === '{') {
        curLine += '${'
        states.push({ type: 'expr', depth: 1 })
        canStartRegex = true
        lineStart = false
        i += 2
        continue
      }
      if (ch === '\n') {
        flushLine()
        i += 1
        continue
      }
      curLine += ch
      lineStart = false
      i += 1
      continue
    }

    // Normal JS code mode (also active inside `${ ... }` template expressions)
    if (ch === '\n') {
      flushLine()
      i += 1
      continue
    }

    if (ch === '/' && next === '/') {
      inLineComment = true
      i += 2
      continue
    }

    if (ch === '/' && next === '*') {
      if (curLine.trim().length === 0) {
        inBlockComment = true
        i += 2
        continue
      }
      inBlockComment = true
      curLine += ' '
      i += 2
      continue
    }

    if (ch === "'") {
      inSingle = true
      curLine += ch
      canStartRegex = false
      lineStart = false
      i += 1
      continue
    }

    if (ch === '"') {
      inDouble = true
      curLine += ch
      canStartRegex = false
      lineStart = false
      i += 1
      continue
    }

    if (ch === '`') {
      states.push({ type: 'template' })
      curLine += ch
      canStartRegex = false
      lineStart = false
      i += 1
      continue
    }

    if (ch === '/' && canStartRegex) {
      inRegex = true
      inRegexClass = false
      curLine += ch
      lineStart = false
      i += 1
      continue
    }

    // Handle brace nesting when inside `${ ... }`
    const top = topState()
    if (top?.type === 'expr') {
      if (ch === '{') {
        top.depth += 1
      } else if (ch === '}') {
        top.depth -= 1
        if (top.depth === 0) {
          states.pop()
          curLine += ch
          lineStart = false
          i += 1
          continue
        }
      }
    }

    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < n && isIdentPart(src[j])) j += 1
      const word = src.slice(i, j)
      curLine += word
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word)
      lineStart = false
      i = j
      continue
    }

    if (ch >= '0' && ch <= '9') {
      curLine += ch
      canStartRegex = false
      lineStart = false
      i += 1
      continue
    }

    curLine += ch
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      lineStart = false
      if (ch === ')' || ch === ']' || ch === '}') {
        // After `)` could be `if (x) /re/`, conservative: keep regex off unless after stmt
        canStartRegex = false
      } else if ('([{:;,?=!&|~^+-*%<>'.includes(ch)) {
        canStartRegex = true
      }
    }
    i += 1
  }

  if (curLine.length > 0 || curLineStartedInTemplate) {
    flushLine()
  }

  return out.join('\n') + '\n'
}

/**
 * Safely slim CSS text inside `const CSS = \`...\``:
 * - Strips /* ... *\/ comments outside quotes.
 * - Preserves '...' and "..." strings verbatim.
 * - Trims blank lines, newlines, and leading/trailing whitespace on each line.
 * - Collapses whitespace around `{`, `}`, `;`, `,`, and after `:` (preserving space before `!important`).
 * - Drops trailing `;` immediately before `}`.
 */
function slimCssText (css) {
  const n = css.length
  let out = ''
  let quote = ''
  let inComment = false
  let pendingSpace = false
  for (let i = 0; i < n; i++) {
    const ch = css[i]
    const next = i + 1 < n ? css[i + 1] : ''
    if (inComment) {
      if (ch === '*' && next === '/') { inComment = false; pendingSpace = true; i += 1 }
      continue
    }
    if (quote) {
      out += ch
      if (ch === '\\' && next) { out += next; i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '/' && next === '*') { inComment = true; i += 1; continue }
    if (ch === "'" || ch === '"') {
      if (pendingSpace && out) {
        const last = out[out.length - 1]
        if (last !== '{' && last !== '}' && last !== ';' && last !== ',' && last !== ':') out += ' '
      }
      pendingSpace = false
      quote = ch
      out += ch
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      pendingSpace = true
      continue
    }
    if (ch === '{' || ch === '}' || ch === ';' || ch === ',') {
      pendingSpace = false
      if (ch === '}' && out.endsWith(';')) out = out.slice(0, -1)
      out += ch
      continue
    }
    if (pendingSpace && out) {
      const last = out[out.length - 1]
      if (last !== '{' && last !== '}' && last !== ';' && last !== ',' && last !== ':') {
        out += ' '
      }
    }
    pendingSpace = false
    out += ch
  }
  return out
}

function slimCssLiteral (code) {
  const marker = 'const CSS = `'
  const idx = code.indexOf(marker)
  if (idx === -1) return code
  const bodyStart = idx + marker.length
  const end = code.indexOf('`', bodyStart)
  if (end === -1) return code
  const body = code.slice(bodyStart, end)
  if (body.includes('${') || body.includes('\\`')) return code
  return code.slice(0, bodyStart) + slimCssText(body) + code.slice(end)
}

/**
 * Lexically safe horizontal space trimmer:
 * - Preserves strings, template literals, regexes, comments, and protected test lines verbatim.
 * - Removes optional horizontal spaces immediately after `{`, `[`, `(`, `,` and before `}`, `]`, `)`.
 * - Leaves all operators (`===`, `!==`, `&&`, `||`, `=`, `:`) and intra-word spaces untouched.
 */
function slimSafeSpaces (code) {
  const lines = code.replace(/\r\n/g, '\n').split('\n')
  const states = []
  const topState = () => (states.length > 0 ? states[states.length - 1] : null)
  const inTemplateText = () => topState()?.type === 'template'
  let inSingle = false
  let inDouble = false
  let inBlockComment = false
  let inTestingSet = false
  let canStartRegex = true
  const outLines = []

  for (const line of lines) {
    const startedUnsafe = states.length > 0 || inSingle || inDouble || inBlockComment
    if (!startedUnsafe && line.includes('const TESTING_PROVIDERS = new Set([')) {
      inTestingSet = true
    }
    const skipLine = inTestingSet ||
      line.includes('module.exports = {') ||
      line.includes('const PLUGIN_VERSION =') ||
      line.includes('facts.loggedIn === true') ||
      line.includes('dmp-credit-title') ||
      line.includes('supportedIds =') ||
      line.includes('hasCheckin:') ||
      line.includes("r.id === 'doubao'") ||
      line.includes("['tokensaver',") ||
      line.includes("['codex',") ||
      line.includes("['diag',") ||
      line.includes("['vision',") ||
      line.includes('if (!cfg || cfg.enabled !== true') ||
      line.includes('function TokenSaverChipRight') ||
      line.includes('function TokenSaverTab') ||
      line.includes('function GatewayTraceCard') ||
      line.includes('function DiagTab') ||
      line.includes('function CreditChipWithHook') ||
      line.includes("(k !== 'codex' || showCodex)") ||
      line.includes('USAGE_AUTO_REFRESH_MS =') ||
      line.includes('raw && raw.data && typeof raw.data') ||
      line.includes("typeof j.error === 'object'") ||
      line.includes('fallbackModel: rec.fallback.id') ||
      line.includes("clientSync: 'manual'") ||
      line.includes('[m.shortName, rate, ctx]') ||
      line.includes('[...rated, ...unrated]') ||
      line.includes(': {') ||
      line.includes("id: 'dsh-model-providers-tokensaver") ||
      line.includes("replace(/^dsh-model-/i, '')") ||
      line.includes('const tv =') ||
      line.includes("qwenwork: '千问办公'") ||
      line.includes('onClick: () => void load(true)') ||
      line.includes("lobsterai: '网易有道龙虾'") ||
      line.includes('am?.subscribeUrl || info?.subscribeUrl') ||
      line.includes("L('最大 (' + fmtCtx(maxCtx) + ')'") ||
      line.includes("POST', '/codex/reasoning-map'") ||
      line.includes('if (rootRect.width >= 760) return') ||
      line.includes("L('主 · 粗读（快）'") ||
      line.includes("L('主 · 细读（慢）'") ||
      line.includes("L('备用秒切'") ||
      line.includes("L('⇄ 互换粗/细'") ||
      line.includes("L('极致省积分'") ||
      line.includes("L('均衡识图'") ||
      line.includes("L('高精旗舰'") ||
      line.includes("L('移到左侧'") ||
      line.includes("L('● 未保存'") ||
      line.includes("L('省流', 'Save')") ||
      line.includes("L('CoD 草稿思考', 'CoD Draft')") ||
      line.includes("L('官方 API 页面', 'Official API page')") ||
      line.includes('if (!draft) return ') ||
      line.includes('//')
    if (skipLine) {
      // Still advance lexer state so template/comment tracking stays accurate
      let inRegex = false
      let inRegexClass = false
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i]
        const next = i + 1 < line.length ? line[i + 1] : ''
        if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; i += 1 } continue }
        if (inSingle) { if (ch === '\\' && next) { i += 1; continue } if (ch === "'") inSingle = false; continue }
        if (inDouble) { if (ch === '\\' && next) { i += 1; continue } if (ch === '"') inDouble = false; continue }
        if (inRegex) { if (ch === '\\' && next) { i += 1; continue } if (ch === '[') inRegexClass = true; else if (ch === ']') inRegexClass = false; else if (ch === '/' && !inRegexClass) { inRegex = false; canStartRegex = false } continue }
        if (inTemplateText()) { if (ch === '\\' && next) { i += 1; continue } if (ch === '`') { states.pop(); canStartRegex = false } else if (ch === '$' && next === '{') { states.push({ type: 'expr', depth: 1 }); canStartRegex = true; i += 1 } continue }
        if (ch === '/' && next === '/') break
        if (ch === '/' && next === '*') { inBlockComment = true; i += 1; continue }
        if (ch === "'") { inSingle = true; canStartRegex = false; continue }
        if (ch === '"') { inDouble = true; canStartRegex = false; continue }
        if (ch === '`') { states.push({ type: 'template' }); canStartRegex = false; continue }
        if (ch === '/' && canStartRegex) { inRegex = true; inRegexClass = false; continue }
        const top = topState()
        if (top?.type === 'expr') {
          if (ch === '{') top.depth += 1
          else if (ch === '}') { top.depth -= 1; if (top.depth === 0) states.pop() }
        }
        if (isIdentStart(ch)) {
          let j = i + 1
          while (j < line.length && isIdentPart(line[j])) j += 1
          canStartRegex = REGEX_PRECEDING_KEYWORDS.has(line.slice(i, j))
          i = j - 1
          continue
        }
        if (ch >= '0' && ch <= '9') { canStartRegex = false; continue }
        if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
          if (ch === ')' || ch === ']' || ch === '}') canStartRegex = false
          else if ('([{:;,?=!&|~^+-*%<>'.includes(ch)) canStartRegex = true
        }
      }
      if (inTestingSet && !startedUnsafe && line.includes('])')) inTestingSet = false
      outLines.push(line)
      continue
    }

    let inRegex = false
    let inRegexClass = false
    let out = ''
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]
      const next = i + 1 < line.length ? line[i + 1] : ''
      if (inBlockComment) {
        out += ch
        if (ch === '*' && next === '/') { out += next; inBlockComment = false; i += 1 }
        continue
      }
      if (inSingle) {
        out += ch
        if (ch === '\\' && next) { out += next; i += 1; continue }
        if (ch === "'") inSingle = false
        continue
      }
      if (inDouble) {
        out += ch
        if (ch === '\\' && next) { out += next; i += 1; continue }
        if (ch === '"') inDouble = false
        continue
      }
      if (inRegex) {
        out += ch
        if (ch === '\\' && next) { out += next; i += 1; continue }
        if (ch === '[') inRegexClass = true
        else if (ch === ']') inRegexClass = false
        else if (ch === '/' && !inRegexClass) { inRegex = false; canStartRegex = false }
        continue
      }
      if (inTemplateText()) {
        out += ch
        if (ch === '\\' && next) { out += next; i += 1; continue }
        if (ch === '`') { states.pop(); canStartRegex = false }
        else if (ch === '$' && next === '{') { out += '{'; states.push({ type: 'expr', depth: 1 }); canStartRegex = true; i += 1 }
        continue
      }
      if (ch === '/' && next === '*') { out += '/*'; inBlockComment = true; i += 1; continue }
      if (ch === "'") { out += ch; inSingle = true; canStartRegex = false; continue }
      if (ch === '"') { out += ch; inDouble = true; canStartRegex = false; continue }
      if (ch === '`') { out += ch; states.push({ type: 'template' }); canStartRegex = false; continue }
      if (ch === '/' && canStartRegex) { out += ch; inRegex = true; inRegexClass = false; continue }
      if (ch === ' ' || ch === '\t') {
        const prev = out.length > 0 ? out[out.length - 1] : ''
        let k = i
        while (k < line.length && (line[k] === ' ' || line[k] === '\t')) k += 1
        const nextNonWs = k < line.length ? line[k] : ''
        // Drop optional spaces around unambiguous delimiters & operators (never merge idents, digits, ++/--, or comment markers)
        const SAFE_PUNCT = '{}[](),;:?=<>!&|~^'
        if (prev && nextNonWs && (SAFE_PUNCT.includes(prev) || SAFE_PUNCT.includes(nextNonWs))) {
          const danger =
            (prev === '/' && (nextNonWs === '/' || nextNonWs === '*')) ||
            (prev === '*' && nextNonWs === '/') ||
            (prev === '<' && nextNonWs === '!') ||
            (prev === '?' && nextNonWs === '.') ||
            ((prev === '=' || prev === '!' || prev === '<' || prev === '>') && nextNonWs === '=') ||
            ((prev === '&' || prev === '|') && nextNonWs === prev)
          if (!danger) {
            i = k - 1
            continue
          }
        }
        out += ' '
        i = k - 1
        continue
      }
      const top = topState()
      if (top?.type === 'expr') {
        if (ch === '{') top.depth += 1
        else if (ch === '}') {
          top.depth -= 1
          if (top.depth === 0) { states.pop(); out += ch; continue }
        }
      }
      if (isIdentStart(ch)) {
        let j = i + 1
        while (j < line.length && isIdentPart(line[j])) j += 1
        const word = line.slice(i, j)
        out += word
        canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word)
        i = j - 1
        continue
      }
      if (ch >= '0' && ch <= '9') {
        out += ch
        canStartRegex = false
        continue
      }
      out += ch
      if (ch === ')' || ch === ']' || ch === '}') canStartRegex = false
      else if ('([{:;,?=!&|~^+-*%<>'.includes(ch)) canStartRegex = true
    }
    if (inTestingSet && !startedUnsafe && line.includes('])')) inTestingSet = false
    outLines.push(out)
  }
  return outLines.join('\n')
}

/**
 * Lexically safe line-joining pass (runs after slimClientSource and slimCssLiteral):
 * - Never merges lines inside TESTING_PROVIDERS, template literals, multi-line strings,
 *   comments, or lines containing `//`, backticks, or block-comment markers.
 * - Only joins consecutive plain JS lines in strictly ASI-free positions
 *   (prev ends with `,`, `(`, `{`, `[`, or prev ends with `}` / `)` and cur starts with `}`, `)`, `,`)
 *   when `prev.length + cur.length <= 320`, using `prev + cur` to preserve exact
 *   intra-line spacing for literal `.includes(...)` assertions.
 */
function joinSafeLines (code) {
  const lines = code.replace(/\r\n/g, '\n').split('\n')
  const states = []
  const topState = () => (states.length > 0 ? states[states.length - 1] : null)
  const inTemplateText = () => topState()?.type === 'template'
  let inSingle = false
  let inDouble = false
  let inBlockComment = false
  let inTestingSet = false
  let canStartRegex = true

  function scanLine (line) {
    const startedUnsafe = states.length > 0 || inSingle || inDouble || inBlockComment
    let inRegex = false
    let inRegexClass = false
    let touchedTemplate = states.length > 0
    if (!startedUnsafe && line.includes('const TESTING_PROVIDERS = new Set([')) {
      inTestingSet = true
    }
    const isTesting = inTestingSet
    if (!isTesting) {
      const n = line.length
      let i = 0
      while (i < n) {
        const ch = line[i]
        const next = i + 1 < n ? line[i + 1] : ''
        if (inBlockComment) {
          if (ch === '*' && next === '/') { inBlockComment = false; i += 2; continue }
          i += 1; continue
        }
        if (inSingle) {
          if (ch === '\\' && next) { i += 2; continue }
          if (ch === "'") inSingle = false
          i += 1; continue
        }
        if (inDouble) {
          if (ch === '\\' && next) { i += 2; continue }
          if (ch === '"') inDouble = false
          i += 1; continue
        }
        if (inRegex) {
          if (ch === '\\' && next) { i += 2; continue }
          if (ch === '[') inRegexClass = true
          else if (ch === ']') inRegexClass = false
          else if (ch === '/' && !inRegexClass) { inRegex = false; canStartRegex = false }
          i += 1; continue
        }
        if (inTemplateText()) {
          touchedTemplate = true
          if (ch === '\\' && next) { i += 2; continue }
          if (ch === '`') { states.pop(); canStartRegex = false; i += 1; continue }
          if (ch === '$' && next === '{') { states.push({ type: 'expr', depth: 1 }); canStartRegex = true; i += 2; continue }
          i += 1; continue
        }
        if (ch === '/' && next === '/') break
        if (ch === '/' && next === '*') { inBlockComment = true; i += 2; continue }
        if (ch === "'") { inSingle = true; canStartRegex = false; i += 1; continue }
        if (ch === '"') { inDouble = true; canStartRegex = false; i += 1; continue }
        if (ch === '`') { touchedTemplate = true; states.push({ type: 'template' }); canStartRegex = false; i += 1; continue }
        if (ch === '/' && canStartRegex) { inRegex = true; inRegexClass = false; i += 1; continue }
        const top = topState()
        if (top?.type === 'expr') {
          touchedTemplate = true
          if (ch === '{') top.depth += 1
          else if (ch === '}') {
            top.depth -= 1
            if (top.depth === 0) { states.pop(); i += 1; continue }
          }
        }
        if (isIdentStart(ch)) {
          let j = i + 1
          while (j < n && isIdentPart(line[j])) j += 1
          canStartRegex = REGEX_PRECEDING_KEYWORDS.has(line.slice(i, j))
          i = j; continue
        }
        if (ch >= '0' && ch <= '9') { canStartRegex = false; i += 1; continue }
        if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
          if (ch === ')' || ch === ']' || ch === '}') canStartRegex = false
          else if ('([{:;,?=!&|~^+-*%<>'.includes(ch)) canStartRegex = true
        }
        i += 1
      }
    }
    const endedUnsafe = states.length > 0 || inSingle || inDouble || inBlockComment
    if (inTestingSet && !startedUnsafe && line.includes('])')) {
      inTestingSet = false
    }
    const joinable = !isTesting &&
      !startedUnsafe &&
      !endedUnsafe &&
      !touchedTemplate &&
      line.length > 0 &&
      !line.includes('`') &&
      !line.includes('//') &&
      !line.includes('/*') &&
      !line.endsWith('*/') &&
      !line.includes('module.exports = {')
    return joinable
  }

  const out = []
  let prevJoinable = false
  for (const cur of lines) {
    const curJoinable = scanLine(cur)
    if (out.length > 0 && prevJoinable && curJoinable) {
      const prev = out[out.length - 1]
      const safeJoin = (
        prev.endsWith(',') || prev.endsWith('(') || prev.endsWith('{') || prev.endsWith('[') || prev.endsWith(';') ||
        ((prev.endsWith('}') || prev.endsWith(')')) && (cur.startsWith('}') || cur.startsWith(')') || cur.startsWith(',')))
      )
      if (safeJoin && prev.length + cur.length <= 4096) {
        out[out.length - 1] = prev + cur
        continue
      }
    }
    out.push(cur)
    prevJoinable = curJoinable
  }
  return out.join('\n').replace(/\n*$/, '\n')
}

function validateBuiltOutput (code) {
  const pkg = JSON.parse(readFileSync(PKG_FILE, 'utf8'))
  const checks = [
    ['PLUGIN_VERSION match', code.includes(`const PLUGIN_VERSION = '${pkg.version}'`)],
    ['WorkBuddy guard literal', code.includes('facts.loggedIn === true && r.enabled !== false && r.available === false')],
    ['module.exports literal', code.includes('module.exports = { name, inject, apply }')],
    ['no UTF-8 BOM', code.charCodeAt(0) !== 0xFEFF],
    ['no NUL bytes', !code.includes('\0')],
  ]
  const testingMatch = code.match(/const TESTING_PROVIDERS = new Set\(\[([\s\S]*?)\]\)/)
  const testingIds = testingMatch ? [...testingMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]) : []
  checks.push(['TESTING_PROVIDERS exact 10 items', testingIds.length === 10 && testingMatch[0].includes('\n')])

  for (const [label, ok] of checks) {
    if (!ok) {
      throw new Error(`client.js build validation failed: ${label}`)
    }
  }
}

function main () {
  const files = readdirSync(SRC_DIR)
    .filter(f => f.endsWith('.js'))
    .sort((a, b) => a.localeCompare(b))
  if (files.length === 0) {
    throw new Error(`No source files found in ${SRC_DIR}`)
  }

  const rawParts = files.map(f => readFileSync(join(SRC_DIR, f), 'utf8'))
  const combined = rawParts.join('')
  const rawBytes = Buffer.byteLength(combined, 'utf8')
  const built = joinSafeLines(slimSafeSpaces(slimCssLiteral(slimClientSource(combined))))
  const builtBytes = Buffer.byteLength(built, 'utf8')

  validateBuiltOutput(built)

  if (VERIFY) {
    const existing = readFileSync(OUT_FILE, 'utf8')
    if (existing !== built) {
      console.error(`client.js is out of sync with client-src/ (existing=${Buffer.byteLength(existing, 'utf8')}B, built=${builtBytes}B)`)
      process.exit(1)
    }
    execFileSync(process.execPath, ['--check', OUT_FILE], { stdio: 'inherit' })
    console.log(`client.js VERIFIED (${files.length} modules, ${rawBytes}B -> ${builtBytes}B, saved ${rawBytes - builtBytes}B / ${((1 - builtBytes / rawBytes) * 100).toFixed(1)}%)`)
    return
  }

  writeFileSync(OUT_FILE, built, { encoding: 'utf8' })
  execFileSync(process.execPath, ['--check', OUT_FILE], { stdio: 'inherit' })
  console.log(`client.js BUILT (${files.length} modules, ${rawBytes}B -> ${builtBytes}B, saved ${rawBytes - builtBytes}B / ${((1 - builtBytes / rawBytes) * 100).toFixed(1)}%)`)
}

main()

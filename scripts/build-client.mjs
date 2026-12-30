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
  const built = slimClientSource(combined)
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

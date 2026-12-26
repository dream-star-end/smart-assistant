import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

type TsTokenKind =
  | 'ws'
  | 'nl'
  | 'comment'
  | 'string'
  | 'template'
  | 'template_head'
  | 'template_middle'
  | 'template_tail'
  | 'regex'
  | 'number'
  | 'ident'
  | 'punct'

interface TsToken {
  kind: TsTokenKind
  raw: string
  closesCondition?: boolean | undefined
}

const REGEX_PRECEDING_KEYWORDS = new Set<string>([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'await',
  'yield',
  'else',
  'do',
])

const CONDITION_HEADER_KEYWORDS = new Set<string>(['if', 'while', 'for', 'with', 'catch'])

const NON_CALL_TYPE_ARG_KEYWORDS = new Set<string>([
  'return',
  'throw',
  'if',
  'for',
  'while',
  'switch',
  'with',
  'catch',
  'else',
  'do',
  'case',
  'typeof',
  'void',
  'delete',
  'new',
  'await',
  'yield',
  'in',
  'of',
  'instanceof',
  'as',
  'satisfies',
  'const',
  'let',
  'var',
])

const NON_METHOD_KEYWORDS = new Set<string>([
  'if',
  'for',
  'while',
  'switch',
  'with',
  'catch',
  'function',
  'return',
  'throw',
  'typeof',
  'void',
  'delete',
  'new',
  'await',
  'yield',
  'else',
  'do',
  'case',
])

const MULTI_CHAR_PUNCT = [
  '===',
  '!==',
  '...',
  '=>',
  '?.',
  '??',
  '<=',
  '>=',
  '==',
  '!=',
  '&&',
  '||',
  '++',
  '--',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
]

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === '_' || ch === '$'
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return isIdentStart(ch) || (code >= 48 && code <= 57)
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return code >= 48 && code <= 57
}

function canStartRegex(prevSig: TsToken | null): boolean {
  if (!prevSig) return true
  if (prevSig.kind === 'ident') {
    return REGEX_PRECEDING_KEYWORDS.has(prevSig.raw)
  }
  if (prevSig.kind === 'punct') {
    if (prevSig.raw === ')') return prevSig.closesCondition === true
    if (prevSig.raw === ']' || prevSig.raw === '++' || prevSig.raw === '--') return false
    return true
  }
  return false
}

function scanTemplateChunk(
  source: string,
  start: number,
  isHead: boolean,
): { end: number; hasExpr: boolean } {
  let pos = start
  while (pos < source.length) {
    const ch = source[pos] || ''
    if (ch === '\\') {
      pos += 2
      continue
    }
    if (ch === '`') {
      return { end: pos + 1, hasExpr: false }
    }
    if (ch === '$' && source[pos + 1] === '{') {
      return { end: pos + 2, hasExpr: true }
    }
    pos += 1
  }
  return { end: source.length, hasExpr: !isHead && false }
}

export function tokenizeWorkerTypeScript(source: string): TsToken[] {
  const tokens: TsToken[] = []
  let prevSig: TsToken | null = null
  const parenConditionStack: boolean[] = []
  const templateBraceDepthStack: number[] = []

  const pushToken = (tok: TsToken): void => {
    tokens.push(tok)
    if (tok.kind !== 'ws' && tok.kind !== 'nl' && tok.kind !== 'comment') {
      prevSig = tok
    }
  }

  let pos = 0
  while (pos < source.length) {
    const ch = source[pos] || ''

    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      let end = pos + 1
      while (
        end < source.length &&
        (source[end] === ' ' ||
          source[end] === '\t' ||
          source[end] === '\f' ||
          source[end] === '\v')
      ) {
        end += 1
      }
      pushToken({ kind: 'ws', raw: source.slice(pos, end) })
      pos = end
      continue
    }

    if (ch === '\r' || ch === '\n') {
      const end = ch === '\r' && source[pos + 1] === '\n' ? pos + 2 : pos + 1
      pushToken({ kind: 'nl', raw: source.slice(pos, end) })
      pos = end
      continue
    }

    if (ch === '/' && source[pos + 1] === '/') {
      let end = pos + 2
      while (end < source.length && source[end] !== '\r' && source[end] !== '\n') {
        end += 1
      }
      pushToken({ kind: 'comment', raw: source.slice(pos, end) })
      pos = end
      continue
    }

    if (ch === '/' && source[pos + 1] === '*') {
      const closeIdx = source.indexOf('*/', pos + 2)
      const end = closeIdx >= 0 ? closeIdx + 2 : source.length
      pushToken({ kind: 'comment', raw: source.slice(pos, end) })
      pos = end
      continue
    }

    if (ch === "'" || ch === '"') {
      const quote = ch
      let end = pos + 1
      while (end < source.length) {
        const cur = source[end] || ''
        if (cur === '\\') {
          end += 2
          continue
        }
        end += 1
        if (cur === quote) break
      }
      pushToken({ kind: 'string', raw: source.slice(pos, end) })
      pos = end
      continue
    }

    if (ch === '`') {
      const scanned = scanTemplateChunk(source, pos + 1, true)
      if (!scanned.hasExpr) {
        pushToken({ kind: 'template', raw: source.slice(pos, scanned.end) })
      } else {
        templateBraceDepthStack.push(0)
        pushToken({ kind: 'template_head', raw: source.slice(pos, scanned.end) })
      }
      pos = scanned.end
      continue
    }

    if (
      ch === '}' &&
      templateBraceDepthStack.length > 0 &&
      templateBraceDepthStack[templateBraceDepthStack.length - 1] === 0
    ) {
      const scanned = scanTemplateChunk(source, pos + 1, false)
      if (scanned.hasExpr) {
        pushToken({ kind: 'template_middle', raw: source.slice(pos, scanned.end) })
      } else {
        templateBraceDepthStack.pop()
        pushToken({ kind: 'template_tail', raw: source.slice(pos, scanned.end) })
      }
      pos = scanned.end
      continue
    }

    if (ch === '/' && canStartRegex(prevSig)) {
      let end = pos + 1
      let inClass = false
      while (end < source.length) {
        const cur = source[end] || ''
        if (cur === '\\') {
          end += 2
          continue
        }
        if (cur === '[') inClass = true
        else if (cur === ']') inClass = false
        else if (cur === '/' && !inClass) {
          end += 1
          break
        }
        end += 1
      }
      while (end < source.length && isIdentStart(source[end] || '')) {
        end += 1
      }
      pushToken({ kind: 'regex', raw: source.slice(pos, end) })
      pos = end
      continue
    }

    if (isDigit(ch) || (ch === '.' && isDigit(source[pos + 1] || ''))) {
      let end = pos + 1
      while (end < source.length) {
        const cur = source[end] || ''
        if (
          isDigit(cur) ||
          isIdentStart(cur) ||
          cur === '.' ||
          ((cur === '+' || cur === '-') && (source[end - 1] === 'e' || source[end - 1] === 'E'))
        ) {
          end += 1
        } else {
          break
        }
      }
      pushToken({ kind: 'number', raw: source.slice(pos, end) })
      pos = end
      continue
    }

    if (isIdentStart(ch)) {
      let end = pos + 1
      while (end < source.length && isIdentPart(source[end] || '')) {
        end += 1
      }
      pushToken({ kind: 'ident', raw: source.slice(pos, end) })
      pos = end
      continue
    }

    if (ch === '(') {
      const sig = prevSig as TsToken | null
      const isCond = sig !== null && sig.kind === 'ident' && CONDITION_HEADER_KEYWORDS.has(sig.raw)
      parenConditionStack.push(isCond)
      pushToken({ kind: 'punct', raw: '(' })
      pos += 1
      continue
    }

    if (ch === ')') {
      const closesCondition = parenConditionStack.pop() === true
      pushToken({ kind: 'punct', raw: ')', closesCondition })
      pos += 1
      continue
    }

    if (ch === '{') {
      if (templateBraceDepthStack.length > 0) {
        const top = templateBraceDepthStack.length - 1
        templateBraceDepthStack[top] = (templateBraceDepthStack[top] || 0) + 1
      }
      pushToken({ kind: 'punct', raw: '{' })
      pos += 1
      continue
    }

    if (ch === '}') {
      if (templateBraceDepthStack.length > 0) {
        const top = templateBraceDepthStack.length - 1
        templateBraceDepthStack[top] = Math.max(0, (templateBraceDepthStack[top] || 0) - 1)
      }
      pushToken({ kind: 'punct', raw: '}' })
      pos += 1
      continue
    }

    let matchedPunct = ''
    for (const candidate of MULTI_CHAR_PUNCT) {
      if (source.startsWith(candidate, pos)) {
        if (candidate === '?.' && isDigit(source[pos + 2] || '')) {
          continue
        }
        matchedPunct = candidate
        break
      }
    }
    if (matchedPunct) {
      pushToken({ kind: 'punct', raw: matchedPunct })
      pos += matchedPunct.length
      continue
    }

    pushToken({ kind: 'punct', raw: ch })
    pos += 1
  }

  return tokens
}

function isIgnorable(tok: TsToken | undefined): boolean {
  return !tok || tok.kind === 'ws' || tok.kind === 'nl' || tok.kind === 'comment'
}

function nextSigIndex(tokens: readonly TsToken[], from: number): number {
  let idx = from
  while (idx < tokens.length && isIgnorable(tokens[idx])) idx += 1
  return idx
}

function prevSigIndex(tokens: readonly TsToken[], from: number): number {
  let idx = from
  while (idx >= 0 && isIgnorable(tokens[idx])) idx -= 1
  return idx
}

function hasNewlineBetween(tokens: readonly TsToken[], start: number, end: number): boolean {
  for (let idx = start; idx < end; idx += 1) {
    if (tokens[idx]?.kind === 'nl') return true
  }
  return false
}

function buildBracketMatches(tokens: readonly TsToken[]): Map<number, number> {
  const matches = new Map<number, number>()
  const stack: Array<{ ch: string; idx: number }> = []
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx]
    if (!tok || tok.kind !== 'punct') continue
    if (tok.raw === '(' || tok.raw === '{' || tok.raw === '[') {
      stack.push({ ch: tok.raw, idx })
    } else if (tok.raw === ')' || tok.raw === '}' || tok.raw === ']') {
      const expectedOpen = tok.raw === ')' ? '(' : tok.raw === '}' ? '{' : '['
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        const entry = stack[s]
        if (entry && entry.ch === expectedOpen) {
          matches.set(entry.idx, idx)
          stack.length = s
          break
        }
      }
    }
  }
  return matches
}

function scanBalancedAngle(
  tokens: readonly TsToken[],
  openAngleIdx: number,
  bracketMatches: ReadonlyMap<number, number>,
): number {
  if (tokens[openAngleIdx]?.kind !== 'punct' || tokens[openAngleIdx]?.raw !== '<') {
    return -1
  }
  let depth = 0
  let idx = openAngleIdx
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (!tok) break
    if (tok.kind === 'punct') {
      if (
        tok.raw === ';' ||
        tok.raw === '&&' ||
        tok.raw === '||' ||
        tok.raw === '===' ||
        tok.raw === '!==' ||
        tok.raw === '==' ||
        tok.raw === '!=' ||
        tok.raw === '++' ||
        tok.raw === '--'
      ) {
        return -1
      }
      if (tok.raw === '(' || tok.raw === '{' || tok.raw === '[') {
        const closed = bracketMatches.get(idx)
        if (closed === undefined) return -1
        idx = closed + 1
        continue
      }
      if (tok.raw === '<') {
        depth += 1
      } else if (tok.raw === '>') {
        depth -= 1
        if (depth === 0) return idx
      }
    }
    idx += 1
  }
  return -1
}

function consumeTypeAnnotation(
  tokens: readonly TsToken[],
  startIdx: number,
  bracketMatches: ReadonlyMap<number, number>,
): number {
  let idx = nextSigIndex(tokens, startIdx)
  if (idx >= tokens.length) return -1

  if (tokens[idx]?.kind === 'punct' && (tokens[idx]?.raw === '|' || tokens[idx]?.raw === '&')) {
    idx = nextSigIndex(tokens, idx + 1)
  }

  let consumedAny = false
  let expectingAtom = true

  while (idx < tokens.length) {
    const sigIdx = nextSigIndex(tokens, idx)
    if (sigIdx >= tokens.length) break
    const tok = tokens[sigIdx]
    if (!tok) break

    if (expectingAtom) {
      if (
        tok.kind === 'ident' &&
        (tok.raw === 'readonly' || tok.raw === 'keyof' || tok.raw === 'unique')
      ) {
        idx = sigIdx + 1
        continue
      }
      if (tok.kind === 'ident' && tok.raw === 'typeof') {
        let qIdx = nextSigIndex(tokens, sigIdx + 1)
        if (tokens[qIdx]?.kind !== 'ident') return consumedAny ? idx : -1
        qIdx += 1
        while (tokens[nextSigIndex(tokens, qIdx)]?.raw === '.') {
          const afterDot = nextSigIndex(tokens, nextSigIndex(tokens, qIdx) + 1)
          if (tokens[afterDot]?.kind !== 'ident') break
          qIdx = afterDot + 1
        }
        idx = qIdx
        consumedAny = true
        expectingAtom = false
        continue
      }

      if (tok.kind === 'ident') {
        let cur = sigIdx + 1
        while (tokens[nextSigIndex(tokens, cur)]?.raw === '.') {
          const dotIdx = nextSigIndex(tokens, cur)
          const afterDot = nextSigIndex(tokens, dotIdx + 1)
          if (tokens[afterDot]?.kind !== 'ident') break
          cur = afterDot + 1
        }
        const maybeAngle = nextSigIndex(tokens, cur)
        if (
          tokens[maybeAngle]?.kind === 'punct' &&
          tokens[maybeAngle]?.raw === '<' &&
          !hasNewlineBetween(tokens, cur, maybeAngle)
        ) {
          const closedAngle = scanBalancedAngle(tokens, maybeAngle, bracketMatches)
          if (closedAngle < 0) return consumedAny ? idx : -1
          cur = closedAngle + 1
        }
        idx = cur
        consumedAny = true
        expectingAtom = false
        continue
      }

      if (tok.kind === 'string' || tok.kind === 'number' || tok.kind === 'template') {
        idx = sigIdx + 1
        consumedAny = true
        expectingAtom = false
        continue
      }

      if (tok.kind === 'punct' && tok.raw === '-' && tokens[sigIdx + 1]?.kind === 'number') {
        idx = sigIdx + 2
        consumedAny = true
        expectingAtom = false
        continue
      }

      if (tok.kind === 'punct' && (tok.raw === '{' || tok.raw === '[' || tok.raw === '(')) {
        const closed = bracketMatches.get(sigIdx)
        if (closed === undefined) return consumedAny ? idx : -1
        let cur = closed + 1
        if (tok.raw === '(') {
          const afterParen = nextSigIndex(tokens, cur)
          if (tokens[afterParen]?.kind === 'punct' && tokens[afterParen]?.raw === '=>') {
            const retEnd = consumeTypeAnnotation(tokens, afterParen + 1, bracketMatches)
            if (retEnd < 0) return -1
            cur = retEnd
          }
        }
        idx = cur
        consumedAny = true
        expectingAtom = false
        continue
      }

      return consumedAny ? idx : -1
    }

    // Postfix array types: T[]
    if (tok.kind === 'punct' && tok.raw === '[') {
      const afterOpen = nextSigIndex(tokens, sigIdx + 1)
      if (tokens[afterOpen]?.kind === 'punct' && tokens[afterOpen]?.raw === ']') {
        idx = afterOpen + 1
        continue
      }
    }

    // Union or intersection continuation: T | U, T & U
    if (tok.kind === 'punct' && (tok.raw === '|' || tok.raw === '&')) {
      idx = sigIdx + 1
      expectingAtom = true
      continue
    }

    break
  }

  return consumedAny && !expectingAtom ? idx : -1
}

type ParamListKind = 'function' | 'arrow' | 'catch'

function classifyParamLists(
  tokens: readonly TsToken[],
  bracketMatches: ReadonlyMap<number, number>,
): {
  paramParens: Map<number, ParamListKind>
  strippedGenericAngles: Map<number, number>
} {
  const paramParens = new Map<number, ParamListKind>()
  const strippedGenericAngles = new Map<number, number>()

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx]
    if (!tok || tok.kind !== 'punct' || tok.raw !== '(') continue
    const closeIdx = bracketMatches.get(idx)
    if (closeIdx === undefined) continue

    let beforeParen = prevSigIndex(tokens, idx - 1)
    let genericOpen = -1
    let genericClose = -1

    if (tokens[beforeParen]?.kind === 'punct' && tokens[beforeParen]?.raw === '>') {
      // Walk backward to find matching '<' if this is a generic parameter list `<T>(...)`
      for (let probe = beforeParen - 1; probe >= 0; probe -= 1) {
        const candidate = tokens[probe]
        if (!candidate) continue
        if (
          candidate.kind === 'punct' &&
          (candidate.raw === ';' || candidate.raw === '{' || candidate.raw === '}')
        ) {
          break
        }
        if (candidate.kind === 'punct' && candidate.raw === '<') {
          if (scanBalancedAngle(tokens, probe, bracketMatches) === beforeParen) {
            genericOpen = probe
            genericClose = beforeParen
            beforeParen = prevSigIndex(tokens, probe - 1)
            break
          }
        }
      }
    }

    const prevTok = tokens[beforeParen]

    if (prevTok?.kind === 'ident' && prevTok.raw === 'catch') {
      paramParens.set(idx, 'catch')
      continue
    }

    if (prevTok?.kind === 'ident' && prevTok.raw === 'function') {
      paramParens.set(idx, 'function')
      if (genericOpen >= 0) strippedGenericAngles.set(genericOpen, genericClose)
      continue
    }

    if (prevTok?.kind === 'ident') {
      const beforeName = prevSigIndex(tokens, beforeParen - 1)
      if (tokens[beforeName]?.kind === 'ident' && tokens[beforeName]?.raw === 'function') {
        paramParens.set(idx, 'function')
        if (genericOpen >= 0) strippedGenericAngles.set(genericOpen, genericClose)
        continue
      }
    }

    // Arrow function check: `(...) =>` or `(...): ReturnType =>`
    const afterClose = nextSigIndex(tokens, closeIdx + 1)
    if (tokens[afterClose]?.kind === 'punct' && tokens[afterClose]?.raw === '=>') {
      paramParens.set(idx, 'arrow')
      if (
        genericOpen >= 0 &&
        (!prevTok ||
          prevTok.kind !== 'ident' ||
          prevTok.raw === 'async' ||
          prevTok.raw === 'return')
      ) {
        strippedGenericAngles.set(genericOpen, genericClose)
      }
      continue
    }
    if (tokens[afterClose]?.kind === 'punct' && tokens[afterClose]?.raw === ':') {
      const afterRet = consumeTypeAnnotation(tokens, afterClose + 1, bracketMatches)
      if (afterRet > 0) {
        const maybeArrow = nextSigIndex(tokens, afterRet)
        if (tokens[maybeArrow]?.kind === 'punct' && tokens[maybeArrow]?.raw === '=>') {
          paramParens.set(idx, 'arrow')
          if (
            genericOpen >= 0 &&
            (!prevTok ||
              prevTok.kind !== 'ident' ||
              prevTok.raw === 'async' ||
              prevTok.raw === 'return')
          ) {
            strippedGenericAngles.set(genericOpen, genericClose)
          }
          continue
        }
      }
    }

    // Object or class method shorthand: `{ foo(a: number): void { ... } }`
    if (prevTok?.kind === 'ident' && !NON_METHOD_KEYWORDS.has(prevTok.raw)) {
      const beforeMethod = prevSigIndex(tokens, beforeParen - 1)
      const beforeMethodTok = tokens[beforeMethod]
      const validMethodPrefix =
        (beforeMethodTok?.kind === 'punct' &&
          (beforeMethodTok.raw === '{' ||
            beforeMethodTok.raw === ',' ||
            beforeMethodTok.raw === ';')) ||
        (beforeMethodTok?.kind === 'ident' &&
          (beforeMethodTok.raw === 'async' ||
            beforeMethodTok.raw === 'get' ||
            beforeMethodTok.raw === 'set' ||
            beforeMethodTok.raw === 'static'))
      if (validMethodPrefix) {
        if (tokens[afterClose]?.kind === 'punct' && tokens[afterClose]?.raw === '{') {
          paramParens.set(idx, 'function')
          if (genericOpen >= 0) strippedGenericAngles.set(genericOpen, genericClose)
          continue
        }
        if (tokens[afterClose]?.kind === 'punct' && tokens[afterClose]?.raw === ':') {
          const afterRet = consumeTypeAnnotation(tokens, afterClose + 1, bracketMatches)
          if (afterRet > 0) {
            const maybeBrace = nextSigIndex(tokens, afterRet)
            if (tokens[maybeBrace]?.kind === 'punct' && tokens[maybeBrace]?.raw === '{') {
              paramParens.set(idx, 'function')
              if (genericOpen >= 0) strippedGenericAngles.set(genericOpen, genericClose)
            }
          }
        }
      }
    }
  }

  return { paramParens, strippedGenericAngles }
}

function skipOptionalSemicolonAndNewline(tokens: readonly TsToken[], from: number): number {
  let idx = from
  while (idx < tokens.length && tokens[idx]?.kind === 'ws') idx += 1
  if (tokens[idx]?.kind === 'punct' && tokens[idx]?.raw === ';') {
    idx += 1
    while (idx < tokens.length && tokens[idx]?.kind === 'ws') idx += 1
  }
  if (tokens[idx]?.kind === 'nl') {
    idx += 1
  }
  return idx
}

function skipStatementToSemicolon(
  tokens: readonly TsToken[],
  from: number,
  bracketMatches: ReadonlyMap<number, number>,
): number {
  let idx = from
  let angleDepth = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (!tok) break
    // Source workers omit semicolons. Never swallow the following declaration
    // when erasing a type import, ambient declaration or type alias.
    if (tok.kind === 'nl' && angleDepth === 0) {
      const next = tokens[nextSigIndex(tokens, idx + 1)]
      if (
        next?.kind === 'ident' &&
        /^(import|export|declare|interface|type|const|let|var|function|async|class)$/.test(next.raw)
      ) {
        return idx + 1
      }
    }
    if (tok.kind === 'punct') {
      if (tok.raw === '(' || tok.raw === '{' || tok.raw === '[') {
        const closed = bracketMatches.get(idx)
        if (closed !== undefined) {
          idx = closed + 1
          continue
        }
      }
      if (tok.raw === '<') angleDepth += 1
      else if (tok.raw === '>' && angleDepth > 0) angleDepth -= 1
      else if (tok.raw === ';' && angleDepth === 0) {
        return skipOptionalSemicolonAndNewline(tokens, idx)
      }
    }
    idx += 1
  }
  return idx
}

function trimTrailingHorizontalWs(out: string[]): void {
  while (out.length > 0) {
    const last = out[out.length - 1] || ''
    if (/^[ \t]+$/.test(last)) out.pop()
    else break
  }
}

interface ScopeFrame {
  openChar: 'root' | '(' | '{' | '['
  paramKind: ParamListKind | null
  inParamDefault: boolean
  inVarDecl: boolean
  varAwaitingColon: boolean
}

interface WorkerLeafSources {
  readonly broker?: string
  readonly browserApi?: string
}

export function stripWorkerTypeScript(source: string, leaves: WorkerLeafSources = {}): string {
  const tokens = tokenizeWorkerTypeScript(source)
  const bracketMatches = buildBracketMatches(tokens)
  const { paramParens, strippedGenericAngles } = classifyParamLists(tokens, bracketMatches)

  const out: string[] = []
  const stack: ScopeFrame[] = [
    {
      openChar: 'root',
      paramKind: null,
      inParamDefault: false,
      inVarDecl: false,
      varAwaitingColon: false,
    },
  ]

  const currentFrame = (): ScopeFrame => stack[stack.length - 1] as ScopeFrame

  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (!tok) break
    const frame = currentFrame()

    // Pre-classified generic parameter lists `<T, U>` on functions/arrows
    const genericClose = strippedGenericAngles.get(idx)
    if (genericClose !== undefined) {
      idx = genericClose + 1
      continue
    }

    // Handle `import ...` statements
    if (tok.kind === 'ident' && tok.raw === 'import') {
      const afterImport = nextSigIndex(tokens, idx + 1)
      const afterTok = tokens[afterImport]
      // Dynamic `import(...)` expression: keep untouched
      if (afterTok?.kind === 'punct' && afterTok.raw === '(') {
        out.push(tok.raw)
        idx += 1
        continue
      }
      // `import type ...`
      if (
        afterTok?.kind === 'ident' &&
        afterTok.raw === 'type' &&
        tokens[nextSigIndex(tokens, afterImport + 1)]?.raw !== 'from'
      ) {
        trimTrailingHorizontalWs(out)
        idx = skipStatementToSemicolon(tokens, idx + 1, bracketMatches)
        continue
      }
      // Find module specifier string in static `import ... from '...'`
      let scan = afterImport
      let specString = ''
      let stmtEnd = -1
      while (scan < tokens.length) {
        const cur = tokens[scan]
        if (!cur) break
        if (cur.kind === 'string') {
          specString = cur.raw.slice(1, -1)
          stmtEnd = skipOptionalSemicolonAndNewline(tokens, scan + 1)
          break
        }
        scan += 1
      }
      if (
        stmtEnd > 0 &&
        (specString === './workerBrokerProxy.js' || specString === './weiboBrowserApi.js')
      ) {
        const leaf = specString === './workerBrokerProxy.js' ? leaves.broker : leaves.browserApi
        if (!leaf) throw new Error(`Missing standalone worker source: ${specString}`)
        trimTrailingHorizontalWs(out)
        out.push(stripWorkerTypeScript(leaf), '\n')
        idx = stmtEnd
        continue
      }
      if (stmtEnd > 0 && specString.startsWith('./sharedIpc')) {
        trimTrailingHorizontalWs(out)
        idx = stmtEnd
        continue
      }
    }

    // Handle `(export )?declare ...`, `(export )?interface ...`, `(export )?type Name = ...`, `export { ... }`, and `export ` modifier
    const isExport = tok.kind === 'ident' && tok.raw === 'export'
    const leadIdx = isExport ? nextSigIndex(tokens, idx + 1) : idx
    const leadTok = tokens[leadIdx]

    if (leadTok?.kind === 'ident' && leadTok.raw === 'declare') {
      const nextAfterDeclare = tokens[nextSigIndex(tokens, leadIdx + 1)]
      if (
        nextAfterDeclare?.kind === 'ident' &&
        !hasNewlineBetween(tokens, leadIdx, nextSigIndex(tokens, leadIdx + 1))
      ) {
        trimTrailingHorizontalWs(out)
        idx = skipStatementToSemicolon(tokens, leadIdx + 1, bracketMatches)
        continue
      }
    }

    if (leadTok?.kind === 'ident' && leadTok.raw === 'interface') {
      const nameIdx = nextSigIndex(tokens, leadIdx + 1)
      if (tokens[nameIdx]?.kind === 'ident' && !hasNewlineBetween(tokens, leadIdx, nameIdx)) {
        let scan = nameIdx + 1
        let angleDepth = 0
        let bodyClose = -1
        while (scan < tokens.length) {
          const cur = tokens[scan]
          if (!cur) break
          if (cur.kind === 'punct') {
            if (cur.raw === '<') angleDepth += 1
            else if (cur.raw === '>' && angleDepth > 0) angleDepth -= 1
            else if (cur.raw === '{' && angleDepth === 0) {
              const closed = bracketMatches.get(scan)
              if (closed !== undefined) bodyClose = closed
              break
            }
          }
          scan += 1
        }
        if (bodyClose >= 0) {
          trimTrailingHorizontalWs(out)
          idx = skipOptionalSemicolonAndNewline(tokens, bodyClose + 1)
          continue
        }
      }
    }

    if (leadTok?.kind === 'ident' && leadTok.raw === 'type') {
      const nameIdx = nextSigIndex(tokens, leadIdx + 1)
      if (tokens[nameIdx]?.kind === 'ident' && !hasNewlineBetween(tokens, leadIdx, nameIdx)) {
        let afterName = nextSigIndex(tokens, nameIdx + 1)
        if (tokens[afterName]?.kind === 'punct' && tokens[afterName]?.raw === '<') {
          const closedAngle = scanBalancedAngle(tokens, afterName, bracketMatches)
          if (closedAngle >= 0) afterName = nextSigIndex(tokens, closedAngle + 1)
        }
        if (tokens[afterName]?.kind === 'punct' && tokens[afterName]?.raw === '=') {
          trimTrailingHorizontalWs(out)
          idx = skipStatementToSemicolon(tokens, afterName + 1, bracketMatches)
          continue
        }
      }
    }

    if (isExport) {
      if (leadTok?.kind === 'punct' && leadTok.raw === '{') {
        const closed = bracketMatches.get(leadIdx)
        if (closed !== undefined) {
          trimTrailingHorizontalWs(out)
          idx = skipOptionalSemicolonAndNewline(tokens, closed + 1)
          continue
        }
      }
      if (
        leadTok?.kind === 'ident' &&
        (leadTok.raw === 'const' ||
          leadTok.raw === 'let' ||
          leadTok.raw === 'var' ||
          leadTok.raw === 'function' ||
          leadTok.raw === 'async' ||
          leadTok.raw === 'class')
      ) {
        idx = leadIdx
        continue
      }
    }

    // Track `const` / `let` / `var` declarators
    if (tok.kind === 'ident' && (tok.raw === 'const' || tok.raw === 'let' || tok.raw === 'var')) {
      frame.inVarDecl = true
      frame.varAwaitingColon = false
      out.push(tok.raw)
      idx += 1
      continue
    }

    if (frame.inVarDecl) {
      if (tok.kind === 'ident') {
        if (tok.raw === 'of' || tok.raw === 'in') {
          frame.inVarDecl = false
          frame.varAwaitingColon = false
        } else if (!frame.varAwaitingColon && prevSigIndex(tokens, idx - 1) >= 0) {
          const prev = tokens[prevSigIndex(tokens, idx - 1)]
          if (
            (prev?.kind === 'ident' &&
              (prev.raw === 'const' || prev.raw === 'let' || prev.raw === 'var')) ||
            (prev?.kind === 'punct' && prev.raw === ',')
          ) {
            frame.varAwaitingColon = true
          }
        } else if (!isIgnorable(tok)) {
          frame.varAwaitingColon = false
        }
      } else if (tok.kind === 'punct') {
        if (tok.raw === ':' && frame.varAwaitingColon) {
          const typeEnd = consumeTypeAnnotation(tokens, idx + 1, bracketMatches)
          if (typeEnd > 0) {
            trimTrailingHorizontalWs(out)
            frame.varAwaitingColon = false
            idx = typeEnd
            continue
          }
        }
        frame.varAwaitingColon = false
        if (tok.raw === ';') {
          frame.inVarDecl = false
        }
      } else if (!isIgnorable(tok)) {
        frame.varAwaitingColon = false
      }
    }

    // Inside a parameter list `(...)` at depth 0: strip `?: Type` and `: Type`
    if (frame.openChar === '(' && frame.paramKind !== null) {
      if (tok.kind === 'punct' && tok.raw === ',' && !frame.inParamDefault) {
        out.push(tok.raw)
        idx += 1
        continue
      }
      if (tok.kind === 'punct' && tok.raw === ',') {
        frame.inParamDefault = false
        out.push(tok.raw)
        idx += 1
        continue
      }
      if (tok.kind === 'punct' && tok.raw === '=' && !frame.inParamDefault) {
        frame.inParamDefault = true
        out.push(tok.raw)
        idx += 1
        continue
      }
      if (!frame.inParamDefault && tok.kind === 'punct') {
        if (
          tok.raw === '?' &&
          tokens[nextSigIndex(tokens, idx + 1)]?.kind === 'punct' &&
          tokens[nextSigIndex(tokens, idx + 1)]?.raw === ':'
        ) {
          const colonIdx = nextSigIndex(tokens, idx + 1)
          const typeEnd = consumeTypeAnnotation(tokens, colonIdx + 1, bracketMatches)
          if (typeEnd > 0) {
            trimTrailingHorizontalWs(out)
            idx = typeEnd
            continue
          }
        }
        if (tok.raw === ':') {
          const typeEnd = consumeTypeAnnotation(tokens, idx + 1, bracketMatches)
          if (typeEnd > 0) {
            trimTrailingHorizontalWs(out)
            idx = typeEnd
            continue
          }
        }
      }
    }

    // `as Type` / `satisfies Type` casts
    if (tok.kind === 'ident' && (tok.raw === 'as' || tok.raw === 'satisfies')) {
      const prevIdx = prevSigIndex(tokens, idx - 1)
      const prevTok = tokens[prevIdx]
      const canFollowExpr =
        prevTok !== undefined &&
        !hasNewlineBetween(tokens, prevIdx, idx) &&
        (prevTok.kind === 'ident' ||
          prevTok.kind === 'number' ||
          prevTok.kind === 'string' ||
          prevTok.kind === 'template' ||
          prevTok.kind === 'template_tail' ||
          prevTok.kind === 'regex' ||
          (prevTok.kind === 'punct' &&
            (prevTok.raw === ')' || prevTok.raw === ']' || prevTok.raw === '}')))
      if (canFollowExpr) {
        const typeEnd = consumeTypeAnnotation(tokens, idx + 1, bracketMatches)
        if (typeEnd > 0) {
          trimTrailingHorizontalWs(out)
          idx = typeEnd
          continue
        }
      }
    }

    // Generic call arguments: `Ident<Type>(...)` (e.g., `new Set<string>(...)`, `new Promise<void>(...)`)
    if (
      tok.kind === 'ident' &&
      !NON_CALL_TYPE_ARG_KEYWORDS.has(tok.raw) &&
      tokens[idx + 1]?.kind === 'punct' &&
      tokens[idx + 1]?.raw === '<'
    ) {
      const closedAngle = scanBalancedAngle(tokens, idx + 1, bracketMatches)
      if (closedAngle > 0) {
        const afterAngle = nextSigIndex(tokens, closedAngle + 1)
        if (tokens[afterAngle]?.kind === 'punct' && tokens[afterAngle]?.raw === '(') {
          out.push(tok.raw)
          idx = closedAngle + 1
          continue
        }
      }
    }

    // Push/pop scope frames for `(`, `{`, `[` and strip return types after `)`
    if (tok.kind === 'punct') {
      if (tok.raw === '(') {
        const pKind = paramParens.get(idx) ?? null
        stack.push({
          openChar: '(',
          paramKind: pKind,
          inParamDefault: false,
          inVarDecl: false,
          varAwaitingColon: false,
        })
        out.push(tok.raw)
        idx += 1
        continue
      }

      if (tok.raw === '{' || tok.raw === '[') {
        stack.push({
          openChar: tok.raw,
          paramKind: null,
          inParamDefault: false,
          inVarDecl: false,
          varAwaitingColon: false,
        })
        out.push(tok.raw)
        idx += 1
        continue
      }

      if (tok.raw === ')' || tok.raw === '}' || tok.raw === ']') {
        const popped = stack.length > 1 ? stack.pop() : null
        out.push(tok.raw)
        // If we just closed a destructuring pattern `{...}` or `[...]` directly after `const`/`let`/`var` (or `,`), arm `varAwaitingColon`
        const parent = currentFrame()
        if ((tok.raw === '}' || tok.raw === ']') && parent.inVarDecl && !parent.varAwaitingColon) {
          const openIdx = popped
            ? (() => {
                for (const [o, c] of bracketMatches.entries()) {
                  if (c === idx) return o
                }
                return -1
              })()
            : -1
          if (openIdx >= 0) {
            const beforeOpen = tokens[prevSigIndex(tokens, openIdx - 1)]
            if (
              (beforeOpen?.kind === 'ident' &&
                (beforeOpen.raw === 'const' ||
                  beforeOpen.raw === 'let' ||
                  beforeOpen.raw === 'var')) ||
              (beforeOpen?.kind === 'punct' && beforeOpen.raw === ',')
            ) {
              parent.varAwaitingColon = true
            }
          }
        }
        // If we just closed a function/arrow parameter list `)`, strip optional `: ReturnType`
        if (
          tok.raw === ')' &&
          popped &&
          (popped.paramKind === 'function' || popped.paramKind === 'arrow')
        ) {
          const afterParen = nextSigIndex(tokens, idx + 1)
          if (tokens[afterParen]?.kind === 'punct' && tokens[afterParen]?.raw === ':') {
            const retEnd = consumeTypeAnnotation(tokens, afterParen + 1, bracketMatches)
            if (retEnd > 0) {
              idx = retEnd
              continue
            }
          }
        }
        idx += 1
        continue
      }
    }

    out.push(tok.raw)
    idx += 1
  }

  return out.join('')
}

function extractNodeBuiltinImports(jsSource: string): {
  imports: string[]
  body: string
} {
  const imports: string[] = []
  const bodyLines: string[] = []
  for (const line of jsSource.split('\n')) {
    const trimmed = line.trim()
    if (/^import\s+.+\s+from\s+['"]node:[^'"]+['"];?$/.test(trimmed)) {
      imports.push(trimmed.endsWith(';') ? trimmed : `${trimmed};`)
    } else {
      bodyLines.push(line)
    }
  }
  return {
    imports,
    body: bodyLines.join('\n').replace(/^\n+/, '').replace(/\n+$/, ''),
  }
}

export function bundleWorkerRuntimeSource(
  sharedIpcTypeScriptSource: string,
  workerRuntimeTypeScriptSource: string,
  leaves: WorkerLeafSources = {},
): string {
  const strippedShared = stripWorkerTypeScript(sharedIpcTypeScriptSource)
  const strippedRuntime = stripWorkerTypeScript(workerRuntimeTypeScriptSource, leaves)
  const sharedParts = extractNodeBuiltinImports(strippedShared)
  const runtimeParts = extractNodeBuiltinImports(strippedRuntime)
  const uniqueImports: string[] = []
  const seenImports = new Set<string>()
  for (const stmt of [...runtimeParts.imports, ...sharedParts.imports]) {
    if (!seenImports.has(stmt)) {
      seenImports.add(stmt)
      uniqueImports.push(stmt)
    }
  }
  return `\n${uniqueImports.join('\n')}\n\n${sharedParts.body}\n\n${runtimeParts.body}\n`
}

export function computeWorkerSourceSha256(source: string): string {
  return createHash('sha256').update(source, 'utf8').digest('hex')
}

async function loadWorkerTypeScriptFile(tsFileName: string): Promise<string> {
  try {
    return await readFile(new URL(`./${tsFileName}`, import.meta.url), 'utf8')
  } catch {
    try {
      return await readFile(
        new URL(`../../../src/plugins/workers/${tsFileName}`, import.meta.url),
        'utf8',
      )
    } catch {
      return await readFile(
        new URL(`./${tsFileName.replace(/\.ts$/, '.js')}`, import.meta.url),
        'utf8',
      )
    }
  }
}

export async function loadBundledWorkerRuntimeSources(): Promise<{
  readonly weiboSource: string
  readonly zhihuSource: string
  readonly weiboSha256: string
  readonly zhihuSha256: string
}> {
  const [sharedSrc, weiboSrc, zhihuSrc, broker, browserApi] = await Promise.all([
    loadWorkerTypeScriptFile('sharedIpc.ts'),
    loadWorkerTypeScriptFile('weiboWorkerRuntime.ts'),
    loadWorkerTypeScriptFile('zhihuWorkerRuntime.ts'),
    loadWorkerTypeScriptFile('workerBrokerProxy.ts'),
    loadWorkerTypeScriptFile('weiboBrowserApi.ts'),
  ])
  const weiboSource = bundleWorkerRuntimeSource(sharedSrc, weiboSrc, { broker, browserApi })
  const zhihuSource = bundleWorkerRuntimeSource(sharedSrc, zhihuSrc, { broker })
  return {
    weiboSource,
    zhihuSource,
    weiboSha256: computeWorkerSourceSha256(weiboSource),
    zhihuSha256: computeWorkerSourceSha256(zhihuSource),
  }
}

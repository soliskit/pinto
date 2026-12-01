// Fail-closed slice-boundary check for line-range mutation slices.
//
// Ranges must be contiguous from line 1 and cover the whole file (the last
// range may use the 99999 sentinel). No mutated-node type may span a range
// boundary: Stryker silently skips a spanning node in every ranged run.
// Container types that no mutator targets may span because their children
// are still checked. Every range must contain at least one candidate mutable
// node (candidate presence is a static source check only - it is NOT proof of
// actual mutant generation; that is verified separately by comparing full
// mutant-report identities against an unranged instrumentation).
//
// JavaScript files are parsed with espree and checked against Salutant's
// original ESTree MAY_SPAN list, unchanged. TypeScript files are parsed with
// the repo's pinned `typescript` package and checked against the verified
// SyntaxKind mapping of that same list (TS-only type containers that emit no
// code are added; everything else stays fail-closed).
//
// Usage: node .github/scripts/check-mutation-ranges.mjs <file> <start-end>...
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import ts from 'typescript'
import { fail, isRecord } from './mutation-shared.mjs'

const load = createRequire(process.cwd() + '/package.json')
// espree ships without type declarations, so it is loaded as an unknown value
// and its parse function is checked before use.
/** @type {unknown} */
const espree = load('espree')
const parseEspree = isRecord(espree) ? espree.parse : undefined
if (typeof parseEspree !== 'function') fail('espree does not export parse')

const [file, ...ranges] = process.argv.slice(2)
if (!file) fail('Usage: check-mutation-ranges.mjs <file> <start-end>...')

const ESTREE_MAY_SPAN = new Set([
  'Program',
  'ImportDeclaration',
  'ExportNamedDeclaration',
  'ExportDefaultDeclaration',
  'ExportAllDeclaration',
  'ClassDeclaration',
  'ClassBody',
  'MethodDefinition',
  'PropertyDefinition',
  'StaticBlock',
  'FunctionDeclaration',
  'VariableDeclaration',
  'VariableDeclarator'
])

// SyntaxKind mapping of the ESTree list above:
//   Program -> SourceFile; ImportDeclaration -> ImportDeclaration;
//   ExportNamed/AllDeclaration -> ExportDeclaration (named/export-* forms only;
//     `export default <expr>` is ExportAssignment, which wraps a mutable
//     expression and stays fail-closed);
//   ClassDeclaration -> ClassDeclaration (TS has no ClassBody node);
//   MethodDefinition -> MethodDeclaration/Constructor/GetAccessor/SetAccessor;
//   PropertyDefinition -> PropertyDeclaration;
//   StaticBlock -> ClassStaticBlockDeclaration;
//   FunctionDeclaration -> FunctionDeclaration;
//   espree VariableDeclaration (the statement) -> VariableStatement +
//     VariableDeclarationList; espree VariableDeclarator -> VariableDeclaration.
// TS-only additions: InterfaceDeclaration and TypeAliasDeclaration emit no
// code and can carry no mutants. EnumDeclaration, ModuleDeclaration,
// ImportEqualsDeclaration and ExportAssignment all emit code and stay
// fail-closed, as does every other kind.
const TS_MAY_SPAN = new Set([
  'SourceFile',
  'ImportDeclaration',
  'ExportDeclaration',
  'ClassDeclaration',
  'MethodDeclaration',
  'Constructor',
  'GetAccessor',
  'SetAccessor',
  'PropertyDeclaration',
  'ClassStaticBlockDeclaration',
  'FunctionDeclaration',
  'VariableStatement',
  'VariableDeclarationList',
  'VariableDeclaration',
  'InterfaceDeclaration',
  'TypeAliasDeclaration'
])

const source = readFileSync(file, 'utf8')
const lineCount = source.split('\n').length - (source.endsWith('\n') ? 1 : 0)
/** @type {number[]} */
const boundaries = []
/** @type {[number, number][]} */
const rangeList = []
let expectStart = 1
for (const r of ranges) {
  const m = /^(\d+)-(\d+)$/.exec(r)
  if (!m) fail(`Bad range "${r}"`)
  const start = Number(m[1])
  const end = Number(m[2])
  if (start !== expectStart) fail(`Range gap or overlap at ${start.toString()} (expected ${expectStart.toString()})`)
  if (start > lineCount) fail(`Range ${r} starts past end of file (${lineCount.toString()} lines)`)
  if (end !== 99999 && end > lineCount) fail(`Range ${r} ends past end of file`)
  if (end !== 99999) boundaries.push(end)
  rangeList.push([start, Math.min(end, lineCount)])
  expectStart = end + 1
}
if (lineCount >= expectStart) {
  fail(`Tail uncovered: file has ${lineCount.toString()} lines but ranges stop at ${(expectStart - 1).toString()}`)
}

/** @type {string[]} */
const bad = []
const candidates = rangeList.map(() => 0)

/**
 * @param {string} type
 * @param {number} startLine
 * @param {number} endLine
 * @param {Set<string>} maySpan
 * @param {boolean} isCandidate
 */
function visit(type, startLine, endLine, maySpan, isCandidate) {
  if (!maySpan.has(type)) {
    for (const b of boundaries) {
      if (startLine <= b && endLine >= b + 1) {
        bad.push(`${type} lines ${startLine.toString()}-${endLine.toString()} spans boundary ${b.toString()}`)
      }
    }
    if (isCandidate) {
      for (let i = 0; i < rangeList.length; i++) {
        if (startLine >= (rangeList[i]?.[0] ?? Infinity) && endLine <= (rangeList[i]?.[1] ?? -Infinity)) candidates[i] = (candidates[i] ?? 0) + 1
      }
    }
  }
}

if (file.endsWith('.ts')) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  /** @param {number} pos */
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1
  // Both the instrumenter (via its Babel parse) and the TypeScript compiler
  // count physical lines from 1, so these line numbers are the same ones the
  // workflow ranges and the guard's boundaries use.
  /** @param {ts.Node} node */
  const walk = (node) => {
    const type = ts.SyntaxKind[node.kind]
    // Candidate predicate: expressions are what mutators target. Modifiers
    // and other keyword tokens are never candidates (and can never span a
    // boundary: they are single-line leaves).
    visit(type, lineOf(node.getStart(sf)), lineOf(node.getEnd()), TS_MAY_SPAN, ts.isExpression(node))
    node.forEachChild(walk)
  }
  walk(sf)
} else {
  /** @type {unknown} */
  const ast = Reflect.apply(parseEspree, espree, [source, { ecmaVersion: 'latest', sourceType: 'module', loc: true }])
  /** @param {unknown} node */
  const walk = (node) => {
    if (!isRecord(node) || typeof node.type !== 'string') return
    const loc = node.loc
    if (isRecord(loc) && isRecord(loc.start) && isRecord(loc.end)) {
      const { line: startLine } = loc.start
      const { line: endLine } = loc.end
      if (typeof startLine === 'number' && typeof endLine === 'number') {
        // Salutant's original predicate: every non-MAY_SPAN node counts as a
        // candidate; actual mutant generation is verified separately.
        visit(node.type, startLine, endLine, ESTREE_MAY_SPAN, true)
      }
    }
    for (const key of Object.keys(node)) {
      const v = node[key]
      if (Array.isArray(v)) {
        /** @type {unknown[]} */
        const items = v
        for (const item of items) walk(item)
      } else if (isRecord(v) && key !== 'loc') walk(v)
    }
  }
  walk(ast)
}

if (bad.length) fail(bad.join('\n'))
for (const [i, count] of candidates.entries()) {
  const [first, last] = rangeList[i] ?? [0, 0]
  if (count === 0) {
    fail(`Range ${first.toString()}-${last.toString()} contains no candidate mutable nodes (candidate-count check; actual mutant identity is verified separately against an unranged report)`)
  }
}
console.log(`OK ${file}: ${boundaries.length.toString()} boundaries, ranges contiguous, tail covered, every range has candidate nodes, no mutable node spans`)

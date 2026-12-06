// Shard test selection from the coverage map. For each ranged shard in
// .github/mutation-ranges.json the selected test list is the shard's own
// files whose covered lines touch the shard's range; a range no listed file
// covers keeps the shard's full list. Selection only removes files, never
// adds. Whole-file shards are untouched.
//
// Modes:
//   write  rewrite the ranged shards' tests fields from the map
//   check  fail unless the map is fresh (every basis file's sha256 and the
//          basis file set itself unchanged) and every ranged shard's tests
//          field equals the map's selection. The shard test guard runs this
//          before any mutation slice, so a stale map or a hand-edited tests
//          field fails fast with the regeneration step named.
//
// Usage: node .github/scripts/select-shard-tests.mjs write|check
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  basisFileList,
  fail,
  measuredTestFiles
} from './coverage-map-basis.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const RANGES_PATH = join(root, '.github', 'mutation-ranges.json')
const MAP_PATH = join(root, '.github', 'mutation-coverage-map.json')
const REGENERATE =
  'regenerate the map: run the Coverage map workflow (Actions > Coverage map > Run workflow) on the branch and commit the artifact'

const mode = process.argv[2]
if (mode !== 'write' && mode !== 'check') {
  fail('Usage: select-shard-tests.mjs write|check')
}

/** @param {string} path */
const sha256 = (path) =>
  createHash('sha256').update(readFileSync(path)).digest('hex')

/**
 * @typedef {{ version: number, basis: Record<string, string>, coverage?: Record<string, Record<string, number[]>> }} CoverageMap
 */

/** @type {unknown} */
const parsedMatrix = JSON.parse(readFileSync(RANGES_PATH, 'utf8'))
const matrix = /** @type {{ include: Array<{ shard: string, target: string, mutate: string, tests?: string }> }} */ (
  parsedMatrix
)
if (!existsSync(MAP_PATH)) {
  fail(`.github/mutation-coverage-map.json is missing; ${REGENERATE}`)
}
/** @type {unknown} */
const parsedMap = JSON.parse(readFileSync(MAP_PATH, 'utf8'))
const map = /** @type {CoverageMap} */ (parsedMap)
if (map.version !== 1) {
  fail('mutation-coverage-map.json has an unsupported shape')
}

// Freshness: the basis file set and every hash must match exactly.
const testFiles = measuredTestFiles(root, map)
const expected = basisFileList(root, testFiles)
const recorded = Object.keys(map.basis).sort()
const setDiff =
  expected.filter((f) => !recorded.includes(f)).map((f) => `added: ${f}`)
    .concat(recorded.filter((f) => !expected.includes(f)).map((f) => `removed: ${f}`))
const hashDiff = recorded
  .filter((f) => expected.includes(f))
  .filter((f) => !existsSync(join(root, f)) || sha256(join(root, f)) !== map.basis[f])
  .map((f) => `changed: ${f}`)
if (setDiff.length > 0 || hashDiff.length > 0) {
  fail(
    `the coverage map is stale:\n${[...setDiff, ...hashDiff].slice(0, 50).join('\n')}\n${REGENERATE}`
  )
}

/**
 * The map's selection for one ranged shard: the shard's own test list minus
 * the files whose covered lines never touch the shard's range. Selection
 * only removes; it never adds a file to a shard. A range no listed file
 * covers keeps the shard's full list.
 * @param {{ shard: string, target: string, mutate: string, tests?: string }} shard
 * @returns {string[]}
 */
function selectionFor(shard) {
  const current = (shard.tests ?? '').split(/\s+/).filter(Boolean)
  if (current.length === 0) {
    fail(`shard ${shard.shard} names no test files`)
  }
  const [file, range] = shard.mutate.split(':')
  const [a, b] = range.split('-').map(Number)
  const selected = current.filter((f) => {
    const entry = map.coverage?.[f]
    if (!entry) fail(`the map has no coverage for ${f}, named by ${shard.shard}`)
    const lines = entry[file]
    return Array.isArray(lines) && lines.some((l) => l >= a && l <= b)
  })
  return selected.length > 0 ? selected : current
}

const ranged = matrix.include.filter(
  (s) => typeof s.target === 'string' && s.mutate.includes(':')
)
const problems = []
let changed = 0
for (const shard of ranged) {
  const selected = selectionFor(shard)
  const canonical = selected.join(' ')
  if (shard.tests !== canonical) {
    changed += 1
    const before = (shard.tests ?? '').split(/\s+/).filter(Boolean).length
    problems.push(
      `${shard.shard}: ${String(before)} -> ${String(selected.length)} test files`
    )
    if (mode === 'write') shard.tests = canonical
  }
}

if (mode === 'write') {
  if (changed > 0) {
    writeFileSync(RANGES_PATH, `${JSON.stringify(matrix, null, 2)}\n`)
  }
  console.log(
    changed > 0
      ? `updated ${String(changed)} shards:\n${problems.join('\n')}`
      : 'every ranged shard already matches the map selection'
  )
} else if (changed > 0) {
  fail(
    `the ranged shards do not match the coverage map selection:\n${problems.join('\n')}\nrun node .github/scripts/select-shard-tests.mjs write`
  )
} else {
  console.log(
    `OK: map fresh and ${String(ranged.length)} ranged shards match the selection`
  )
}

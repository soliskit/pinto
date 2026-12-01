// Planned-coverage gate for the mutation matrix: for every ranged target,
// the planned shards (line range x mutator family) must cover the whole
// file's mutants exactly once, by direct enumeration with the pinned
// instrumenter - generation only, no mutation run. Stryker's instrumenter
// generates additional mutants when families are excluded, so each shard's
// runnable set is enumerated with that shard's own exclusions (every other
// family the instrumenter generates on the file), exactly as the shard's
// generated config does. Range-contained families are not enough: a family
// whose base mutants span the range edge stays unexcluded otherwise. The
// original whole-file inventory must still be covered exactly
// once: a base mutant planned into no shard or into two shards fails here
// before any slice starts. An exclusion-induced extra mutant may run in at
// most one shard. Shards with no expected mutants also fail (a vacuous
// shard would fail its job later; failing here is faster and clearer). The
// instrumenter is not a repo dependency: CI installs it into a scratch
// prefix and passes that prefix as INSTRUMENTER_PREFIX.
//
// Usage: INSTRUMENTER_PREFIX=<path with node_modules> node .github/scripts/check-planned-coverage.mjs
import { readFileSync } from 'node:fs'
import { fail, keyOf, loadEnumerator, readShards } from './mutation-shared.mjs'

const enumerate = loadEnumerator()
const allShards = readShards()
const targets = [
  ...new Set(
    allShards.filter((s) => s.mutate.includes(':')).map((s) => s.target)
  )
]

for (const target of targets) {
  const shards = allShards.filter((s) => s.target === target)
  const first = shards.at(0)
  if (!first) fail(`Target ${String(target)} has no shards`)
  const file = first.mutate.split(':')[0]
  if (!file) fail(`Target ${String(target)} has a shard without a file`)
  if (shards.some((s) => s.mutate.split(':')[0] !== file)) fail(`Target ${String(target)} maps to more than one file`)
  const content = readFileSync(file, 'utf8')
  const all = await enumerate(file, content, [])
  const baseKeys = new Set(all.map(keyOf))
  const knownMutators = new Set(all.map((m) => m.mutatorName))

  // Runnable set of each shard: its range x family, enumerated with the
  // shard's own exclusions so expectations match what its run instruments.
  /** @type {Map<string, number>} */
  const covered = new Map()
  for (const shard of shards) {
    const range = shard.mutate.split(':')[1]
    if (!range) fail(`Shard ${shard.shard} has no line range`)
    const [a, b] = range.split('-').map(Number)
    /** @param {import('./mutation-shared.mjs').Mutant} m */
    const inR = (m) => m.start.line >= a && m.end.line <= b
    const inRangeBase = all.filter(inR)
    const families = shard.mutators ?? []
    for (const name of families) {
      if (!knownMutators.has(name)) fail(`Shard ${shard.shard} names unknown mutator "${name}"`)
    }
    let expected
    if (shard.mutators) {
      const excluded = [...knownMutators].filter((name) => !families.includes(name)).sort()
      expected = (await enumerate(file, content, excluded)).filter((m) => inR(m) && families.includes(m.mutatorName))
    } else {
      expected = inRangeBase
    }
    if (expected.length === 0) fail(`Shard ${shard.shard} expects 0 mutants (vacuous shard)`)
    for (const m of expected) covered.set(keyOf(m), (covered.get(keyOf(m)) ?? 0) + 1)
  }

  const problems = []
  for (const m of all) {
    const n = covered.get(keyOf(m)) ?? 0
    if (n === 0) problems.push(`MISSING: ${keyOf(m)}`)
    else if (n > 1) problems.push(`DUPLICATE x${n.toString()}: ${keyOf(m)}`)
  }
  for (const [key, n] of covered) {
    if (!baseKeys.has(key) && n > 1) problems.push(`DUPLICATE exclusion-induced mutant x${n.toString()}: ${key}`)
  }
  if (problems.length) {
    fail(
      `Planned coverage failed for ${file} (${all.length.toString()} base mutants, ${shards.length.toString()} shards):\n${problems.slice(0, 50).join('\n')}${problems.length > 50 ? `\n...and ${(problems.length - 50).toString()} more` : ''}`
    )
  }
  const extra = [...covered.keys()].filter((k) => !baseKeys.has(k)).length
  console.log(
    `OK ${file}: ${all.length.toString()} base mutants covered exactly once across ${shards.length.toString()} shards (${extra.toString()} exclusion-induced mutants each running in exactly one shard)`
  )
}

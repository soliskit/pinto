// Dump the full mutant list for one file, as content identities, using the
// pinned @stryker-mutator/instrumenter. The instrumenter is not a repo
// dependency: CI installs it into a scratch prefix and passes that prefix as
// INSTRUMENTER_PREFIX; numeric ids are per-run and meaningless, so the dump
// keeps only content identity: mutator name, replacement, and location.
// The instrumenter's raw locations are 0-based while the JSON reports are
// 1-based (lines and columns), so this dump normalizes to the report basis
// (+1) and the completeness check compares like with like.
//
// Usage: INSTRUMENTER_PREFIX=<path with node_modules> node .github/scripts/dump-mutants.mjs <file> <out.json>
import { readFileSync, writeFileSync } from 'node:fs'
import { fail, loadEnumerator } from './mutation-shared.mjs'

const [file, out] = process.argv.slice(2)
if (!file || !out) fail('Usage: dump-mutants.mjs <file> <out.json>')
const enumerate = loadEnumerator()
const mutants = await enumerate(file, readFileSync(file, 'utf8'), [])
writeFileSync(out, JSON.stringify(mutants))
console.log(`${file}: ${mutants.length.toString()} mutants dumped`)

// In-job mutation evidence check for one shard. After Stryker exits, this
// enumerates the mutants expected in the shard's range (and mutator family,
// when the shard carries one) with the pinned instrumenter and compares them
// against the report produced in this job. The enumeration applies the
// shard's own mutator exclusions: Stryker's instrumenter generates
// additional mutants when families are excluded, so expectations must be
// built with the same exclusions the run used. A missing report, a missing,
// unexpected or duplicated mutant, an unrecognized mutant status, a vacuous
// shard or a shard with no test-killed mutant fails the job. Excluded-family
// mutants appear in the report with status "Ignored" (enumerated, not run);
// they must be exactly the mutants outside the shard's family, and any
// terminal status on one of them fails the job. Status counts and survivor
// identities are appended to the job summary and printed to the log. The
// instrumenter is not a repo dependency: CI installs it into a scratch
// prefix and passes that prefix as INSTRUMENTER_PREFIX.
//
// Usage: INSTRUMENTER_PREFIX=<path with node_modules> node .github/scripts/verify-mutation-report.mjs <shard>
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { fail, isRecord, keyOf, loadEnumerator, readLocation, readShards } from './mutation-shared.mjs'

/**
 * @typedef {{ mutatorName: string, replacement: string | undefined, status: string, location: import('./mutation-shared.mjs').Location }} ReportedMutant
 */

const [shardName] = process.argv.slice(2)
const enumerate = loadEnumerator()

const shard = readShards().find((s) => s.shard === shardName)
if (!shard) fail(`Unknown shard "${shardName}"`)
const [file, range] = shard.mutate.split(':')
if (!file) fail(`Shard ${shard.shard} has no file`)
let rangeStart = 1
let rangeEnd = Infinity
if (range) {
  const m = /^(\d+)-(\d+)$/.exec(range)
  if (!m) fail(`Bad range "${range}" in shard ${shard.shard}`)
  rangeStart = Number(m[1])
  rangeEnd = Number(m[2])
}
/** @param {import('./mutation-shared.mjs').Mutant} m */
const inRange = (m) => m.start.line >= rangeStart && m.end.line <= rangeEnd

const content = readFileSync(file, 'utf8')
/** @param {string[]} excludedMutations */
const enumerateInRange = async (excludedMutations) => (await enumerate(file, content, excludedMutations)).filter(inRange)

// Expectations must match what the run instruments: when the shard carries a
// mutator family, enumerate with the shard's own exclusions (every other
// family the instrumenter generates on the file), exactly as the shard's
// generated config does. Range-contained families are not enough: a family
// whose base mutants span the range edge stays unexcluded otherwise, and
// exclusion changes generation, so its mutants would run inside the range.
const baseResult = await enumerate(file, content, [])
const knownMutators = new Set(baseResult.map((m) => m.mutatorName))
const families = shard.mutators
let expected = baseResult.filter(inRange)
if (families) {
  const excluded = [...knownMutators].filter((name) => !families.includes(name)).sort()
  expected = await enumerateInRange(excluded)
}

const reportPath = 'reports/mutation/mutation.json'
if (!existsSync(reportPath)) fail(`Missing report: ${reportPath} was not produced in this job`)
/** @type {unknown} */
const report = JSON.parse(readFileSync(reportPath, 'utf8'))
const reportEntry = isRecord(report) && isRecord(report.files) ? report.files[file] : undefined
const reportedRaw = isRecord(reportEntry) ? reportEntry.mutants : undefined
if (!Array.isArray(reportedRaw)) fail(`Report contains no entry for ${file}`)
/** @type {unknown[]} */
const reportedList = reportedRaw
/** @type {ReportedMutant[]} */
const actual = reportedList.map((m) => {
  const location = isRecord(m) ? readLocation(m.location) : undefined
  if (!isRecord(m) || typeof m.mutatorName !== 'string' || typeof m.status !== 'string' || !location) {
    return fail(`Report for ${file} has a mutant without mutatorName, status and location`)
  }
  return {
    mutatorName: m.mutatorName,
    replacement: typeof m.replacement === 'string' ? m.replacement : undefined,
    status: m.status,
    location
  }
})

const KNOWN_STATUSES = new Set(['Killed', 'Survived', 'Timeout', 'NoCoverage', 'CompileError', 'RuntimeError'])
/**
 * @param {ReportedMutant} m
 * @returns {string | null}
 */
const statusProblem = (m) => {
  const ignoredExpected = families && !families.includes(m.mutatorName)
  if (ignoredExpected) {
    return m.status === 'Ignored'
      ? null
      : `excluded mutator ${m.mutatorName} at ${m.location.start.line.toString()} ran with status "${m.status}"`
  }
  return KNOWN_STATUSES.has(m.status) ? null : `${m.mutatorName} at ${m.location.start.line.toString()}: status "${m.status}"`
}
/** @type {Map<string, number>} */
const expectedCounts = new Map()
for (const m of expected) expectedCounts.set(keyOf(m), (expectedCounts.get(keyOf(m)) ?? 0) + 1)
/** @type {Map<string, number>} */
const actualCounts = new Map()
/** @type {string[]} */
const statusProblems = []
for (const m of actual) {
  const problem = statusProblem(m)
  if (problem) statusProblems.push(problem)
  const key = keyOf({
    mutatorName: m.mutatorName,
    replacement: m.replacement,
    start: m.location.start,
    end: m.location.end
  })
  actualCounts.set(key, (actualCounts.get(key) ?? 0) + 1)
}
if (statusProblems.length) fail(`Unrecognized mutant status in ${shard.shard}:\n${statusProblems.join('\n')}`)

/** @type {string[]} */
const problems = []
for (const [key, n] of expectedCounts) {
  const got = actualCounts.get(key) ?? 0
  if (got < n) problems.push(`MISSING x${(n - got).toString()}: ${key}`)
  else if (got > n) problems.push(`DUPLICATE x${(got - n).toString()}: ${key}`)
}
for (const [key, n] of actualCounts) {
  if (!expectedCounts.has(key)) problems.push(`UNEXPECTED x${n.toString()}: ${key}`)
}
if (actual.length === 0) fail(`Vacuous slice: ${shard.shard} report lists 0 mutants`)
if (problems.length) {
  fail(
    `Report does not match expected mutants for ${shard.shard} (${expected.length.toString()} expected, ${actual.length.toString()} reported):\n${problems.slice(0, 50).join('\n')}${problems.length > 50 ? `\n...and ${(problems.length - 50).toString()} more` : ''}`
  )
}
const ran = actual.filter((m) => m.status !== 'Ignored')
if (ran.length === 0) fail(`Vacuous slice: ${shard.shard} report lists ${actual.length.toString()} mutants, none run`)
const killed = ran.filter((m) => m.status === 'Killed').length
if (killed === 0) {
  fail(`Zero-kill slice: ${ran.length.toString()} mutants run, none killed by a failing test - rollout stops`)
}

// Score floor: this slice's score must stay at or above its minimum in
// .github/mutation-minimums.json, keyed by shard name. Killed and Timeout
// count as caught; compile and runtime errors are left out, as Stryker does.
// A shard with no entry fails, so a new shard cannot join without one.
// Raise a minimum when tests improve; lowering one is not allowed.
/** @type {unknown} */
const minimums = JSON.parse(readFileSync('.github/mutation-minimums.json', 'utf8'))
if (!isRecord(minimums)) fail('.github/mutation-minimums.json is not an object')
const floor = minimums[shard.shard]
if (typeof floor !== 'number') fail(`No minimum score for shard ${shard.shard} in .github/mutation-minimums.json`)
const caught = ran.filter((m) => m.status === 'Killed' || m.status === 'Timeout').length
const scored = ran.filter((m) => ['Killed', 'Timeout', 'Survived', 'NoCoverage'].includes(m.status)).length
const score = scored === 0 ? 0 : (100 * caught) / scored
if (score < floor) {
  fail(`${shard.shard} mutation score ${score.toFixed(2)} is below its minimum ${floor.toString()}`)
}

/** @type {Record<string, number>} */
const counts = {}
for (const m of actual) counts[m.status] = (counts[m.status] ?? 0) + 1
const survivors = ran.filter((m) => m.status === 'Survived' || m.status === 'NoCoverage')
const lines = [
  `### ${shard.shard}: ${ran.length.toString()} mutants run, ${killed.toString()} killed`,
  '',
  `Score ${score.toFixed(2)} against a minimum of ${floor.toString()}.`,
  '',
  '| Status | Count |',
  '| --- | ---: |',
  ...Object.entries(counts).map(([s, n]) => `| ${s} | ${n.toString()} |`),
  '',
  survivors.length
    ? `Surviving mutants: ${survivors.map((m) => `${m.mutatorName} at ${m.location.start.line.toString()}:${m.location.start.column.toString()}`).join('; ')}`
    : 'No surviving mutants.',
  ''
]
const summary = lines.join('\n')
console.log(summary)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)

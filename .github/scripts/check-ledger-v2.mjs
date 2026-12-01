// Prototype v2.1: fail-closed ledger checker. Verifies wrapper evidence OUTSIDE
// Stryker before a shard's mutation report may count. GATE AFTER RAW REPORT:
// Stryker's verdicts are generated as-is; this checker only decides acceptance.
//
//   node check-ledger-v2.mjs --ledger <dir> --report <mutation.json> --shard <name> --head <sha>
//
// Policy (every BLOCK names its reason; exit 0 pass / 1 block):
//   - ledger dir missing/unreadable, malformed/schema-invalid records -> BLOCK
//     (kind/invocationId/mutantId/pid/node always required; start: finite
//     startedMs; terminal: strictly boolean clean + mode; heartbeat: finite at
//     + strictly boolean childAlive)
//   - every record must bind to --shard/--head -> else BLOCK
//   - report must echo FIRST_FAIL_SHARD=<shard> and GITHUB_SHA=<head> in
//     config.commandRunner.command -> else BLOCK (anti-staleness binding;
//     NOT tamper-proof against a forged report - documented limitation)
//   - dry run: exactly one __dry_run__ invocation, terminal clean mode=all-passed
//   - Killed id: START + terminal clean mode=stopped-at-first-failure, same
//     invocation AND terminal.mutantId === id
//   - Survived id: START + terminal clean mode=all-passed, same invocation AND
//     terminal.mutantId === id
//   - Timeout id: START, NO terminal, and heartbeat alive near the kill
//     (last heartbeat at >= startedMs + report duration - 3000ms slack) with
//     childAlive === true. A terminal record on a Timeout id, a stale
//     heartbeat, or a dead-child heartbeat -> BLOCK (race-aware; no guessing)
//   - Ignored id with any record -> BLOCK
//   - orphan records: any terminal/heartbeat whose invocationId no START
//     claims -> BLOCK; any start for an unknown mutant id -> BLOCK
//   - each runnable id: exactly one START; duplicates -> BLOCK
//   - duplicate terminal or heartbeat per invocation -> BLOCK
//   - unknown report status (NoCoverage, ...) -> BLOCK (no weaker acceptance)
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord } from './mutation-shared.mjs'

/**
 * @typedef {{ invocationId: string, mutantId: string, runId: string, shard: string, head: string, pid: number, node: string }} LedgerBase
 * @typedef {LedgerBase & { kind: 'start', startedMs: number }} StartRecord
 * @typedef {LedgerBase & { kind: 'terminal', clean: boolean, mode: string, error: unknown }} TerminalRecord
 * @typedef {LedgerBase & { kind: 'heartbeat', at: number, childAlive: boolean }} HeartbeatRecord
 * @typedef {StartRecord | TerminalRecord | HeartbeatRecord} LedgerRecord
 * @typedef {{ id: string, status: unknown, duration: unknown }} ReportedMutant
 */

/** @param {unknown} err */
const errorMessage = (err) => (err instanceof Error ? err.message : String(err))

const args = process.argv.slice(2)
/** @param {string} name */
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? (args.at(i + 1) ?? null) : null
}
const ledgerDir = opt('--ledger')
const reportPath = opt('--report')
const shard = opt('--shard')
const head = opt('--head')
const expectedRunId = opt('--run-id')
if (!ledgerDir || !reportPath || !shard || !head) {
  console.error('usage: check-ledger-v2.mjs --ledger <dir> --report <mutation.json> --shard <name> --head <sha> --run-id <expected>')
  process.exit(2)
}

/** @type {string[]} */
const blocks = []
/** @param {string} reason */
const block = (reason) => blocks.push(reason)

if (!existsSync(ledgerDir)) block(`ledger directory missing: ${ledgerDir}`)
/** @type {unknown} */
let report
try {
  report = JSON.parse(readFileSync(reportPath, 'utf8'))
} catch (err) {
  block(`report unreadable: ${errorMessage(err)}`)
}
if (blocks.length) {
  for (const b of blocks) console.error(`BLOCK: ${b}`)
  process.exit(1)
}

// Report <-> invocation binding: the wrapper command in the Stryker config
// echoes shard/head, and Stryker records the config in the report.
const reportConfig = isRecord(report) ? report.config : undefined
const commandRunner = isRecord(reportConfig) ? reportConfig.commandRunner : undefined
const cmd = isRecord(commandRunner) ? commandRunner.command : undefined
if (typeof cmd !== 'string' || !cmd.includes(`FIRST_FAIL_SHARD=${shard}`) || !cmd.includes(`GITHUB_SHA=${head}`)) {
  block(`report not bound to shard/head: config.commandRunner.command ${typeof cmd === 'string' ? 'does not echo the FIRST_FAIL_SHARD/GITHUB_SHA flags' : 'is missing'}`)
}
const runIdMatch = typeof cmd === 'string' ? /FIRST_FAIL_RUN_ID=(\S+)/.exec(cmd) : null
const reportRunId = runIdMatch ? runIdMatch[1] : null
if (!reportRunId) block('report not bound to a run: config.commandRunner.command carries no FIRST_FAIL_RUN_ID')
// External expectation: the caller (CI) names the run it expects. Mutual
// ledger<->report consistency alone cannot catch a consistently STALE pair.
if (!expectedRunId) block('no expected run identity supplied (--run-id required; refusing to qualify without an external anchor)')
else if (reportRunId && reportRunId !== expectedRunId) block(`report run ${reportRunId} != expected run ${expectedRunId} (stale or foreign report)`)

/** @type {ReportedMutant[]} */
const mutants = []
const reportFiles = isRecord(report) && isRecord(report.files) ? report.files : {}
for (const [fileName, fileEntry] of Object.entries(reportFiles)) {
  const list = isRecord(fileEntry) ? (fileEntry.mutants ?? []) : []
  if (!Array.isArray(list)) {
    block(`report entry ${fileName} has a mutants field that is not a list`)
    continue
  }
  /** @type {unknown[]} */
  const entries = list
  for (const m of entries) {
    if (!isRecord(m)) {
      block(`report entry ${fileName} has a mutant that is not an object`)
      continue
    }
    mutants.push({ id: String(m.id), status: m.status, duration: m.duration })
  }
}
if (mutants.length === 0) block('report contains no mutants - vacuous qualification (nothing was tested)')
const byId = new Map(mutants.map((m) => [m.id, m]))

/**
 * @param {unknown} v
 * @returns {v is number}
 */
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v)
/**
 * @param {unknown} v
 * @returns {v is string}
 */
const isNonEmptyStr = (v) => typeof v === 'string' && v.length > 0
const KINDS = new Set(['start', 'terminal', 'heartbeat'])

/** @type {{ name: string, rec: LedgerRecord }[]} */
const records = []
for (const name of readdirSync(ledgerDir)) {
  if (!name.endsWith('.json') || name.endsWith('.tmp')) continue
  /** @type {unknown} */
  let rec
  try {
    rec = JSON.parse(readFileSync(join(ledgerDir, name), 'utf8'))
  } catch (err) {
    block(`malformed record ${name}: ${errorMessage(err)}`)
    continue
  }
  /** @param {string} why */
  const bad = (why) => block(`record ${name}: ${why}`)
  if (!isRecord(rec)) { bad('not an object'); continue }
  const { kind, invocationId, mutantId, runId, pid, node } = rec
  if (typeof kind !== 'string' || !KINDS.has(kind)) { bad(`unknown kind ${String(kind)}`); continue }
  if (!isNonEmptyStr(invocationId)) { bad('missing/invalid invocationId'); continue }
  if (!isNonEmptyStr(mutantId)) { bad('missing/invalid mutantId'); continue }
  if (!isNonEmptyStr(runId)) { bad('missing/invalid runId'); continue }
  if (reportRunId && runId !== reportRunId) { bad(`runId ${runId} != report run ${reportRunId} (stale/foreign ledger or report)`); continue }
  if (rec.shard !== shard) { bad(`shard ${String(rec.shard)} != ${shard}`); continue }
  if (rec.head !== head) { bad('head mismatch'); continue }
  if (!isFiniteNum(pid)) { bad('missing/invalid pid'); continue }
  if (!isNonEmptyStr(node)) { bad('missing/invalid node'); continue }
  const common = { invocationId, mutantId, runId, shard, head, pid, node }
  if (kind === 'start') {
    if (!isFiniteNum(rec.startedMs)) { bad('missing/invalid startedMs'); continue }
    records.push({ name, rec: { ...common, kind, startedMs: rec.startedMs } })
  } else if (kind === 'terminal') {
    if (typeof rec.clean !== 'boolean') { bad('clean not strictly boolean'); continue }
    if (!isNonEmptyStr(rec.mode)) { bad('missing/invalid mode'); continue }
    if (rec.clean && rec.mode !== 'all-passed' && rec.mode !== 'stopped-at-first-failure') {
      bad(`clean terminal with unexpected mode ${rec.mode}`); continue
    }
    records.push({ name, rec: { ...common, kind, clean: rec.clean, mode: rec.mode, error: rec.error } })
  } else {
    if (!isFiniteNum(rec.at)) { bad('missing/invalid at'); continue }
    if (typeof rec.childAlive !== 'boolean') { bad('missing/invalid childAlive'); continue }
    records.push({ name, rec: { ...common, kind: 'heartbeat', at: rec.at, childAlive: rec.childAlive } })
  }
}

/** @type {Map<string, StartRecord[]>} */
const starts = new Map() // mutantId -> [rec]
/** @type {Map<string, TerminalRecord>} */
const terminals = new Map() // invocationId -> rec
/** @type {Map<string, HeartbeatRecord>} */
const heartbeats = new Map() // invocationId -> rec
for (const { rec } of records) {
  if (rec.kind === 'start') {
    const list = starts.get(rec.mutantId) ?? []
    list.push(rec)
    starts.set(rec.mutantId, list)
  } else if (rec.kind === 'terminal') {
    if (terminals.has(rec.invocationId)) block(`duplicate terminal for ${rec.invocationId}`)
    terminals.set(rec.invocationId, rec)
  } else {
    if (heartbeats.has(rec.invocationId)) block(`duplicate heartbeat for ${rec.invocationId}`)
    heartbeats.set(rec.invocationId, rec)
  }
}

// Orphan starts (unknown mutant ids)
for (const id of starts.keys()) {
  if (id !== '__dry_run__' && !byId.has(id)) block(`orphan start record for unknown mutant id ${id}`)
}

// Dry run accounting
const dryStarts = starts.get('__dry_run__') ?? []
const dryStart = dryStarts.at(0)
if (dryStarts.length !== 1 || !dryStart) block(`expected exactly 1 dry-run start, found ${dryStarts.length.toString()}`)
else {
  const t = terminals.get(dryStart.invocationId)
  if (!t) block('dry run: no terminal record')
  else if (t.mutantId !== '__dry_run__') block(`dry run: terminal names mutant ${t.mutantId}`)
  else if (!t.clean || t.mode !== 'all-passed') block(`dry run: terminal not clean all-passed (clean=${String(t.clean)} mode=${t.mode} error=${String(t.error)})`)
}

// Every terminal/heartbeat must be claimed by exactly one known START
const claimed = new Set()
for (const list of starts.values()) for (const s of list) claimed.add(s.invocationId)

// Per-mutant accounting
for (const m of mutants) {
  const id = m.id
  const status = m.status
  const s = starts.get(id) ?? []
  if (status === 'Ignored') {
    if (s.length) block(`Ignored mutant ${id} has ${s.length.toString()} start record(s)`)
    continue
  }
  const start = s.at(0)
  if (s.length !== 1 || !start) {
    block(`mutant ${id} (${String(status)}): expected exactly 1 start, found ${s.length.toString()}`)
    continue
  }
  const t = terminals.get(start.invocationId)
  if (status === 'Killed') {
    if (!t) block(`Killed ${id}: no terminal record (wrapper crash reads as Killed under Stryker)`)
    else if (t.mutantId !== id) block(`Killed ${id}: terminal names mutant ${t.mutantId} on the same invocation`)
    else if (!t.clean) block(`Killed ${id}: terminal not clean (mode=${t.mode} error=${String(t.error)})`)
    else if (t.mode !== 'stopped-at-first-failure') block(`Killed ${id}: unexpected mode ${t.mode}`)
  } else if (status === 'Survived') {
    if (!t) block(`Survived ${id}: no terminal record`)
    else if (t.mutantId !== id) block(`Survived ${id}: terminal names mutant ${t.mutantId} on the same invocation`)
    else if (!t.clean) block(`Survived ${id}: terminal not clean (mode=${t.mode} error=${String(t.error)})`)
    else if (t.mode !== 'all-passed') block(`Survived ${id}: unexpected mode ${t.mode}`)
  } else if (status === 'Timeout') {
    if (t) block(`Timeout ${id}: terminal record present - cannot positively match external kill (race), blocking`)
    const hb = heartbeats.get(start.invocationId)
    const duration = isFiniteNum(m.duration) ? m.duration : null
    if (!hb) block(`Timeout ${id}: no heartbeat - wrapper aliveness at cutoff unproven`)
    else if (hb.mutantId !== id) block(`Timeout ${id}: heartbeat names mutant ${hb.mutantId} on the same invocation`)
    else if (duration === null) block(`Timeout ${id}: report carries no numeric duration`)
    else if (!hb.childAlive) block(`Timeout ${id}: heartbeat shows child dead before the cutoff - wrapper alive but tests not running`)
    else if (hb.at < start.startedMs + duration - 3000) block(`Timeout ${id}: heartbeat stopped ${(start.startedMs + duration - hb.at).toString()}ms before cutoff - wrapper died early`)
  } else {
    block(`mutant ${id}: unhandled status ${String(status)}`)
  }
}

// Orphan terminals/heartbeats (unclaimed invocation ids)
for (const [inv, t] of terminals) {
  if (!claimed.has(inv)) block(`orphan terminal record: invocation ${inv} has no start (mutant ${t.mutantId}, clean=${String(t.clean)} error=${typeof t.error === 'string' ? t.error : t.error === undefined || t.error === null ? 'null' : JSON.stringify(t.error)})`)
}
for (const [inv, h] of heartbeats) {
  if (!claimed.has(inv)) block(`orphan heartbeat record: invocation ${inv} has no start (mutant ${h.mutantId})`)
}

if (blocks.length) {
  for (const b of blocks) console.error(`BLOCK: ${b}`)
  console.error(`RESULT: BLOCK (${blocks.length.toString()} reason(s))`)
  process.exit(1)
}
console.log(`RESULT: PASS (${mutants.length.toString()} mutants, ${starts.size.toString()} invocations bound)`)

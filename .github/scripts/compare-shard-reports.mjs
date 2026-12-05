// Compares two Stryker JSON reports for one shard: old test selection vs
// new, same head, same Stryker. Keys mutants by mutator, location and
// replacement. killed -> survived blocks the rollout; killed <-> timeout
// label changes are listed for David's call; survived -> killed is an
// improvement; any Error status is an anomaly. Writes a comparison JSON and
// prints one summary line per changed mutant.
//
// Usage: node compare-shard-reports.mjs <old.json> <new.json> <out.json> <oldSeconds> <newSeconds>
import { readFileSync, writeFileSync } from 'node:fs'

const [oldPath, newPath, outPath, oldSeconds, newSeconds] = process.argv.slice(2)

/** @param {string} path @returns {Map<string, string>} */
function verdicts(path) {
  const report = JSON.parse(readFileSync(path, 'utf8'))
  const map = new Map()
  for (const file of Object.values(report.files ?? {})) {
    for (const m of file.mutants ?? []) {
      const key = `${m.mutatorName}|${m.location.start.line}:${m.location.start.column}-${m.location.end.line}:${m.location.end.column}|${m.replacement ?? ''}`
      map.set(key, m.status)
    }
  }
  return map
}

const oldV = verdicts(oldPath)
const newV = verdicts(newPath)
const blocked = []
const labelChanges = []
const improved = []
const anomalies = []
for (const [key, before] of oldV) {
  const after = newV.get(key) ?? 'MISSING'
  if (after === before) continue
  const pair = `${before} -> ${after}`
  if (before === 'Killed' && (after === 'Survived' || after === 'MISSING')) {
    blocked.push(`${key}: ${pair}`)
  } else if (
    (before === 'Killed' && after === 'Timeout') ||
    (before === 'Timeout' && after === 'Killed')
  ) {
    labelChanges.push(`${key}: ${pair}`)
  } else if (before === 'Survived' && after === 'Killed') {
    improved.push(`${key}: ${pair}`)
  } else {
    anomalies.push(`${key}: ${pair}`)
  }
}
for (const [key, after] of newV) {
  if (!oldV.has(key)) anomalies.push(`${key}: MISSING -> ${after}`)
}
const result = {
  mutants: oldV.size,
  unchanged: oldV.size - blocked.length - labelChanges.length - improved.length - anomalies.length,
  blocked,
  labelChanges,
  improved,
  anomalies,
  oldSeconds: Number(oldSeconds),
  newSeconds: Number(newSeconds)
}
writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`)
for (const line of [...blocked, ...labelChanges, ...improved, ...anomalies]) {
  console.log(line)
}
console.log(
  `mutants=${String(oldV.size)} unchanged=${String(result.unchanged)} blocked=${String(blocked.length)} label=${String(labelChanges.length)} improved=${String(improved.length)} anomalies=${String(anomalies.length)} old=${oldSeconds}s new=${newSeconds}s`
)
if (blocked.length > 0 || anomalies.length > 0) process.exit(1)

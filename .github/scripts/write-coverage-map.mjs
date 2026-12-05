// Coverage-map generator for shard test selection. Runs every test file the
// mutation matrix names, one file per run, under the measurement preloads
// (PINTO_MEASURE): browser captures give the executed lines of
// public/room.js, server V8 reports give the executed lines of src/index.ts.
// The map binds itself to the exact inputs by sha256: package.json, the
// lockfile, every file under src/ and public/, and the transitive relative
// imports of the measured test files. The selection script reads this map;
// the shard test guard re-checks the hashes and the selected lists, so a
// change to any input fails the guard until the map is regenerated.
//
// Usage: node .github/scripts/write-coverage-map.mjs [--out <path>]
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mergeV8Entries } from '../../test/measurement/v8merge.mjs'
import {
  basisFileList,
  measuredTestFiles
} from './coverage-map-basis.mjs'
import { toFileCoverage } from '../../test/measurement/convert.mjs'
import {
  MeasurementFailure,
  checkNavigationCoverage,
  validateBrowserDir,
  validateServerDir
} from '../../test/measurement/validate.mjs'
import { scopedSourceBindings } from '../../test/measurement/node-source-identity.mjs'
import { readFile, root, serverFiles } from '../../test/measurement/filelists.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ROOM = 'public/room.js'
const INDEX = 'src/index.ts'
const ROOM_URL = '/room.js'
const PER_FILE_TIMEOUT_MS = 15 * 60 * 1000

const args = process.argv.slice(2)
const out =
  args.includes('--out') && args[args.indexOf('--out') + 1]
    ? resolve(args[args.indexOf('--out') + 1])
    : join(root, '.github', 'mutation-coverage-map.json')

const fail = (msg) => {
  console.error(msg)
  process.exit(1)
}

/** @param {string} path */
const sha256 = (path) =>
  createHash('sha256').update(readFileSync(path)).digest('hex')

/**
 * Runs one test file under the measurement preloads.
 * @param {string} testFile @param {string} dir
 */
function runTestFile(testFile, dir) {
  mkdirSync(join(dir, 'server'), { recursive: true })
  mkdirSync(join(dir, 'browser'), { recursive: true })
  const env = {
    ...process.env,
    PINTO_MEASURE: '1',
    PINTO_MEASURE_DIR: dir,
    NODE_V8_COVERAGE: join(dir, 'server'),
    NODE_OPTIONS: [
      `--import ${join(here, '../../test/measurement/server-preload.mjs')}`,
      `--import ${join(here, '../../test/measurement/browser-preload.mjs')}`,
      process.env.NODE_OPTIONS || ''
    ].join(' ')
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      ['--test', '--test-timeout=120000', testFile],
      { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'], shell: false }
    )
    const killer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectPromise(
        new MeasurementFailure(`${testFile} exceeded 15 minutes; map not written`)
      )
    }, PER_FILE_TIMEOUT_MS)
    child.on('exit', (code) => {
      clearTimeout(killer)
      if (code === 0) resolvePromise(undefined)
      else
        rejectPromise(
          new MeasurementFailure(`${testFile} exited ${String(code)}; map not written`)
        )
    })
  })
}

/**
 * @param {import('../../test/measurement/runtime-coverage.d.mts').RuntimeCoverageData} data
 * @returns {number[]}
 */
function coveredLines(data) {
  const lines = new Set()
  for (const [id, loc] of Object.entries(data.statementMap)) {
    if ((data.s[id] ?? 0) > 0) {
      for (let l = loc.start.line; l <= loc.end.line; l++) lines.add(l)
    }
  }
  return [...lines].sort((a, b) => a - b)
}

/**
 * Covered lines of the two targets from one measured run directory.
 * @param {string} dir @param {number} runStartedAt
 * @returns {Promise<{ room: number[], index: number[] }>}
 */
async function linesFor(dir, runStartedAt) {
  // A file that never starts the server leaves no server reports; that is
  // empty coverage, not a failed run. The both-targets-empty check below
  // still fails the generation for a file that exercises neither target.
  const serverDir = join(dir, 'server')
  const hasReports = readdirSync(serverDir).some((f) => f.endsWith('.json'))
  let index = []
  if (hasReports) {
    const bindings = scopedSourceBindings(serverFiles())
    const serverEntries = validateServerDir(
      serverDir,
      runStartedAt,
      new Set(serverFiles().map((f) => f.url)),
      bindings
    )
    const serverMerged = mergeV8Entries(
      serverEntries.map((e) => ({
        url: e.url,
        source: readFile(fileURLToPath(/** @type {string} */ (e.url))),
        functions: e.functions
      }))
    )
    const indexMerged = serverMerged.get(
      serverFiles().find((f) => f.rel === INDEX).url
    )
    index = indexMerged
      ? coveredLines(await toFileCoverage(indexMerged, join(root, INDEX)))
      : []
  }

  let room = []
  const browserDir = join(dir, 'browser')
  const captures = validateBrowserDir(browserDir)
  if (captures.length > 0) {
    checkNavigationCoverage(browserDir)
    const browserMerged = mergeV8Entries(
      captures.map((e) => {
        try {
          return { url: new URL(String(e.url)).pathname, source: e.source, functions: e.functions }
        } catch {
          return { url: e.url, source: e.source, functions: e.functions }
        }
      })
    )
    const roomMerged = browserMerged.get(ROOM_URL)
    if (roomMerged) {
      room = coveredLines(await toFileCoverage(roomMerged, join(root, ROOM)))
    }
  }
  return { room, index }
}

let existingMap
if (existsSync(out)) {
  try {
    existingMap = JSON.parse(readFileSync(out, 'utf8'))
  } catch {
    fail(`existing map at ${out} is unreadable; refusing to build on it`)
  }
}
const testFiles = measuredTestFiles(root, existingMap)
console.error(
  `measuring ${String(testFiles.length)} test files: ${testFiles.join(', ')}`
)
const workDir = mkdtempSync(join(tmpdir(), 'pinto-coverage-map-'))
/** @type {Record<string, { room: number[], index: number[] }>} */
const perFile = {}
for (const testFile of testFiles) {
  const dir = join(workDir, testFile.replaceAll('/', '_'))
  console.error(`--- ${testFile}`)
  const runStartedAt = Date.now()
  await runTestFile(testFile, dir)
  perFile[testFile] = await linesFor(dir, runStartedAt)
  console.error(
    `${testFile}: ${ROOM} ${String(perFile[testFile].room.length)} lines, ${INDEX} ${String(perFile[testFile].index.length)} lines`
  )
}

for (const testFile of testFiles) {
  if (perFile[testFile].room.length === 0 && perFile[testFile].index.length === 0) {
    fail(
      `${testFile} recorded no coverage on either target; the measurement is incomplete and the map is not written`
    )
  }
}

/** @type {Record<string, string>} */
const basis = {}
for (const rel of basisFileList(root, testFiles)) basis[rel] = sha256(join(root, rel))

const roomCandidates = testFiles.filter((f) => perFile[f].room.length > 0)
const indexCandidates = testFiles.filter((f) => perFile[f].index.length > 0)

/** @type {Record<string, Record<string, number[]>>} */
const coverage = {}
for (const testFile of testFiles) {
  coverage[testFile] = {
    [ROOM]: perFile[testFile].room,
    [INDEX]: perFile[testFile].index
  }
}

const map = {
  comment:
    'Coverage-based shard test selection, generated by .github/scripts/write-coverage-map.mjs under the measurement preloads. basis binds the map to its inputs by sha256: any change to a listed file makes the map stale and the shard test guard fails until the map is regenerated. candidates lists the test files that execute each ranged target; selection keeps, per shard range, the candidates whose covered lines touch the range, and a range no candidate touches keeps the full candidate list.',
  version: 1,
  basis,
  candidates: { room: roomCandidates, index: indexCandidates },
  coverage
}
writeFileSync(out, `${JSON.stringify(map, null, 2)}\n`)
console.error(`map written to ${out}`)

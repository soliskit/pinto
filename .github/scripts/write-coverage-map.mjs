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
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mergeV8Entries } from '../../test/measurement/v8merge.mjs'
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

// The measured test files: every file any shard names, plus any candidate
// list an existing map already carries, so regeneration never loses a
// candidate to an earlier selection.
/** @returns {string[]} */
function measuredTestFiles() {
  const matrix = JSON.parse(
    readFileSync(join(root, '.github', 'mutation-ranges.json'), 'utf8')
  )
  const files = new Set()
  for (const entry of matrix.include) {
    // Only ranged shards matter: their test lists are what selection
    // rewrites. Whole-file shards keep their own single test file.
    if (!String(entry.mutate ?? '').includes(':')) continue
    for (const f of String(entry.tests ?? '').split(/\s+/).filter(Boolean)) {
      files.add(f)
    }
  }
  if (existsSync(out)) {
    try {
      const existing = JSON.parse(readFileSync(out, 'utf8'))
      for (const list of Object.values(existing.candidates ?? {})) {
        for (const f of list) files.add(f)
      }
    } catch {
      fail(`existing map at ${out} is unreadable; refusing to build on it`)
    }
  }
  return [...files].sort()
}

// Transitive relative imports of the measured files, so the basis covers the
// helpers a coverage result depends on. Bare specifiers resolve into
// node_modules, whose identity the lockfile hash already binds.
/** @param {string[]} entries @returns {string[]} */
function transitiveLocalImports(entries) {
  const seen = new Set()
  const queue = [...entries]
  const IMPORT =
    /(?:import|export)[^'"]*?\bfrom\s*['"]([^'"]+)['"]|import\s*\(?\s*['"]([^'"]+)['"]/g
  while (queue.length > 0) {
    const rel = queue.pop()
    if (seen.has(rel)) continue
    seen.add(rel)
    const abs = join(root, rel)
    let text
    try {
      text = readFileSync(abs, 'utf8')
    } catch {
      fail(`basis walk cannot read ${rel}`)
    }
    for (const match of text.matchAll(IMPORT)) {
      const spec = match[1] ?? match[2]
      if (!spec || !spec.startsWith('.')) continue
      const base = resolve(dirname(abs), spec)
      const candidates = statSync(base, { throwIfNoEntry: false })?.isDirectory()
        ? ['index.ts', 'index.mts', 'index.mjs', 'index.js'].map((n) =>
            join(base, n)
          )
        : [base, `${base}.ts`, `${base}.mts`, `${base}.mjs`, `${base}.js`]
      const found = candidates.find((c) => existsSync(c))
      if (!found) fail(`basis walk cannot resolve ${spec} from ${rel}`)
      queue.push(
        relativeToRoot(found)
      )
    }
  }
  return [...seen].sort()
}

/** @param {string} abs */
const relativeToRoot = (abs) => relative(root, abs)

/** @param {string} dir @returns {string[]} */
function listTree(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...listTree(p))
    else out.push(p)
  }
  return out
}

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

const testFiles = measuredTestFiles()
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

const basisFiles = new Set(['package.json', 'package-lock.json'])
for (const dir of ['src', 'public']) {
  for (const abs of listTree(join(root, dir))) basisFiles.add(relativeToRoot(abs))
}
for (const rel of transitiveLocalImports(testFiles)) basisFiles.add(rel)
/** @type {Record<string, string>} */
const basis = {}
for (const rel of [...basisFiles].sort()) basis[rel] = sha256(join(root, rel))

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

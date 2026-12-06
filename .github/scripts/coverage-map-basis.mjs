// Shared basis walk for the coverage map: the exact set of files the map's
// coverage numbers depend on. The generator hashes this set into the map,
// and the shard test guard recomputes the set and the hashes, so a change
// to any input fails the guard until the map is regenerated. The set is
// package.json and the lockfile (dependency identity), every file under
// src/ and public/ (application and served code), and the transitive
// relative imports of the measured test files (their helpers).
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

/** @param {string} msg @returns {never} */
export const fail = (msg) => {
  console.error(msg)
  process.exit(1)
}

/** @param {string} root @param {string} abs */
export const relativeToRoot = (root, abs) => relative(root, abs)

/** @param {string} dir @returns {string[]} */
export function listTree(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...listTree(p))
    else out.push(p)
  }
  return out
}

/**
 * The measured test files: every file any shard names, plus any candidate
 * list an existing map already carries, so regeneration never loses a
 * candidate to an earlier selection.
 * @param {string} root @param {Record<string, unknown> | undefined} existingMap
 * @returns {string[]}
 */
export function measuredTestFiles(root, existingMap) {
  /** @type {unknown} */
  const parsedMatrix = JSON.parse(
    readFileSync(join(root, '.github', 'mutation-ranges.json'), 'utf8')
  )
  const matrix = /** @type {{ include: Array<{ mutate?: string, tests?: string }> }} */ (
    parsedMatrix
  )
  /** @type {Set<string>} */
  const files = new Set()
  for (const entry of matrix.include) {
    // Only ranged shards matter: their test lists are what selection
    // rewrites. Whole-file shards keep their own single test file.
    if (!(entry.mutate ?? '').includes(':')) continue
    for (const f of (entry.tests ?? '').split(/\s+/).filter(Boolean)) {
      files.add(f)
    }
  }
  if (existingMap) {
    for (const list of Object.values(existingMap.candidates ?? {})) {
      for (const f of /** @type {string[]} */ (list)) files.add(f)
    }
  }
  return [...files].sort()
}

/**
 * Transitive relative imports of the given files. Bare specifiers resolve
 * into node_modules, whose identity the lockfile hash already binds.
 * @param {string} root @param {string[]} entries @returns {string[]}
 */
export function transitiveLocalImports(root, entries) {
  /** @type {Set<string>} */
  const seen = new Set()
  const queue = [...entries]
  const IMPORT =
    /(?:import|export)[^'"]*?\bfrom\s*['"]([^'"]+)['"]|import\s*\(?\s*['"]([^'"]+)['"]/g
  while (queue.length > 0) {
    const rel = /** @type {string} */ (queue.pop())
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
      const spec = match.slice(1).find((g) => g)
      if (!spec || !spec.startsWith('.')) continue
      const base = resolve(dirname(abs), spec)
      const candidates = statSync(base, { throwIfNoEntry: false })?.isDirectory()
        ? ['index.ts', 'index.mts', 'index.mjs', 'index.js'].map((n) =>
            join(base, n)
          )
        : [base, `${base}.ts`, `${base}.mts`, `${base}.mjs`, `${base}.js`]
      const found = candidates.find((c) => existsSync(c))
      if (!found) fail(`basis walk cannot resolve ${spec} from ${rel}`)
      queue.push(relativeToRoot(root, found))
    }
  }
  return [...seen].sort()
}

/**
 * The full sorted basis file list for the given measured test files.
 * @param {string} root @param {string[]} testFiles @returns {string[]}
 */
export function basisFileList(root, testFiles) {
  const files = new Set(['package.json', 'package-lock.json'])
  for (const dir of ['src', 'public']) {
    for (const abs of listTree(join(root, dir))) files.add(relativeToRoot(root, abs))
  }
  for (const rel of transitiveLocalImports(root, testFiles)) files.add(rel)
  return [...files].sort()
}

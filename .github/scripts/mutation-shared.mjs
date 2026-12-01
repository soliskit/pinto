// Shared helpers for the mutation-evidence scripts in this directory: the
// failure exit, runtime shape checks for JSON and for the pinned Stryker
// instrumenter (installed by CI into a scratch prefix, so it is loaded as an
// unknown value and checked before use), and the shard matrix reader.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

/**
 * @param {string} msg
 * @returns {never}
 */
export const fail = (msg) => {
  console.error(msg)
  process.exit(1)
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * @typedef {{ line: number, column: number }} Point
 * @typedef {{ start: Point, end: Point }} Location
 * @typedef {{ mutatorName: string, replacement: string | undefined, start: Point, end: Point }} Mutant
 * @typedef {{ shard: string, target: string | undefined, mutate: string, mutators: string[] | undefined }} Shard
 */

/**
 * @param {unknown} p
 * @returns {p is Point}
 */
export const isPoint = (p) => isRecord(p) && typeof p.line === 'number' && typeof p.column === 'number'

/**
 * Reads a { start, end } pair of points.
 * @param {unknown} value
 * @returns {Location | undefined}
 */
export const readLocation = (value) => {
  if (!isRecord(value)) return undefined
  const { start, end } = value
  return isPoint(start) && isPoint(end) ? { start, end } : undefined
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string')

/**
 * Reads and checks the mutation matrix.
 * @returns {Shard[]}
 */
export const readShards = () => {
  /** @type {unknown} */
  const matrix = JSON.parse(readFileSync('.github/mutation-ranges.json', 'utf8'))
  if (!isRecord(matrix) || !Array.isArray(matrix.include)) {
    return fail('.github/mutation-ranges.json has no include list')
  }
  /** @type {unknown[]} */
  const include = matrix.include
  return include.map((entry) => {
    if (!isRecord(entry) || typeof entry.shard !== 'string' || typeof entry.mutate !== 'string') {
      return fail('.github/mutation-ranges.json has an entry without string shard and mutate fields')
    }
    if (entry.target !== undefined && typeof entry.target !== 'string') {
      return fail(`Shard ${entry.shard} has a non-string target`)
    }
    if (entry.mutators !== undefined && !isStringArray(entry.mutators)) {
      return fail(`Shard ${entry.shard} has a mutators field that is not a list of strings`)
    }
    return { shard: entry.shard, target: entry.target, mutate: entry.mutate, mutators: entry.mutators }
  })
}

/**
 * Reads a function member from a loaded package or object.
 * @param {unknown} owner
 * @param {string} name
 * @returns {Function}
 */
const functionMember = (owner, name) => {
  const member = isRecord(owner) ? owner[name] : undefined
  if (typeof member !== 'function') return fail(`${name} is not provided by the pinned package`)
  return member
}

/**
 * Calls a method on a value from a loaded package.
 * @param {unknown} owner
 * @param {string} name
 * @param {unknown[]} callArgs
 * @returns {unknown}
 */
const callMethod = (owner, name, callArgs) => {
  /** @type {unknown} */
  const result = Reflect.apply(functionMember(owner, name), owner, callArgs)
  return result
}

const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  trace: () => undefined,
  fatal: () => undefined,
  isTraceEnabled: () => false,
  isDebugEnabled: () => false
}

/**
 * Builds the enumerator for the pinned instrumenter. Raw instrumenter
 * locations are 0-based while the json reports are 1-based (lines and
 * columns), so enumerated mutants are normalized to the report basis (+1).
 * @returns {(file: string, content: string, excludedMutations: string[]) => Promise<Mutant[]>}
 */
export const loadEnumerator = () => {
  const prefix = process.env.INSTRUMENTER_PREFIX
  if (!prefix) return fail('INSTRUMENTER_PREFIX is not set')
  const load = createRequire(`${prefix}/node_modules/x.js`)
  /** @type {unknown} */
  const instrumenterPackage = load('@stryker-mutator/instrumenter')
  /** @type {unknown} */
  const injectorPackage = load('typed-inject')
  /** @type {unknown} */
  const injector = Reflect.apply(functionMember(injectorPackage, 'createInjector'), undefined, [])
  /** @type {unknown} */
  const instrumenter = Reflect.apply(functionMember(instrumenterPackage, 'createInstrumenter'), undefined, [
    callMethod(injector, 'provideValue', ['logger', logger])
  ])
  return async (file, content, excludedMutations) => {
    /** @type {unknown} */
    const result = await callMethod(instrumenter, 'instrument', [
      [{ name: file, mutate: true, content }],
      {
        mutate: [file],
        reporters: [],
        testRunner: 'command',
        plugins: [],
        allowEmpty: true,
        ignorers: [],
        excludedMutations,
        mutator: { name: 'DEFAULT', plugins: null, excludedMutations }
      }
    ])
    if (!isRecord(result) || !Array.isArray(result.mutants)) {
      return fail('The instrumenter returned an unsupported result shape')
    }
    /** @type {unknown[]} */
    const mutants = result.mutants
    return mutants.map((m) => {
      const location = isRecord(m) ? readLocation(m.location) : undefined
      if (!isRecord(m) || typeof m.mutatorName !== 'string' || !location) {
        return fail('The instrumenter returned a mutant without mutatorName and location')
      }
      return {
        mutatorName: m.mutatorName,
        replacement: typeof m.replacement === 'string' ? m.replacement : undefined,
        start: { line: location.start.line + 1, column: location.start.column + 1 },
        end: { line: location.end.line + 1, column: location.end.column + 1 }
      }
    })
  }
}

/**
 * Content identity of a mutant: mutator, location and replacement.
 * @param {Mutant} m
 * @returns {string}
 */
export const keyOf = (m) =>
  `${m.mutatorName}|${m.start.line.toString()}:${m.start.column.toString()}-${m.end.line.toString()}:${m.end.column.toString()}|${m.replacement ?? ''}`

// Prototype v2: fd 3 protocol = READY handshake, then FIRST-FAIL <json name>.
// Fatal semantics unchanged from the reviewed v1 (todo/skip top-level fields,
// presence-based, {failing:true} fatal on Node 26.13.0). Yields nothing but
// one empty chunk; silent when fd 3 is closed.
import { writeSync } from 'node:fs'

/** @param {string} line */
const say = (line) => {
  try {
    writeSync(3, line)
    return true
  } catch {
    return false
  }
}

/**
 * @param {AsyncIterable<unknown>} source
 * @returns {AsyncGenerator<string, void>}
 */
export default async function* firstFailReporter(source) {
  say('READY\n')
  for await (const event of source) {
    if (
      typeof event === 'object' &&
      event !== null &&
      'type' in event &&
      event.type === 'test:fail' &&
      'data' in event &&
      typeof event.data === 'object' &&
      event.data !== null
    ) {
      const data = event.data
      if (!('todo' in data && data.todo !== undefined) && !('skip' in data && data.skip !== undefined)) {
        say(`FIRST-FAIL ${JSON.stringify('name' in data ? (data.name ?? null) : null)}\n`)
        yield ''
        return
      }
    }
  }
}

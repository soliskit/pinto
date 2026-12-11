import { spawnSync } from 'node:child_process'
import { readFileSync, readlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const entries = new Set(
  [
    'src/index.ts',
    'test/default-port-server.helper.mjs',
    'test/default-port-client.helper.mjs',
    'test/default-port-https-client.helper.mjs'
  ].map((file) => resolve(root, file))
)

/** @returns {'Pinto test process' | 'something else' | 'unknown'} */
function listenerCategory() {
  const result = spawnSync('ss', ['-Hltpn', 'sport = :443'], {
    encoding: 'utf8',
    timeout: 1000,
    maxBuffer: 16384,
    stdio: ['ignore', 'pipe', 'ignore']
  })
  if (result.status !== 0 || !result.stdout.trim()) return 'unknown'
  let hidden = false
  for (const row of result.stdout.trim().split('\n')) {
    const pids = [...row.matchAll(/\bpid=([1-9]\d{0,9}),/g)]
    if (pids.length === 0) hidden = true
    for (const [, pid] of pids) {
      try {
        const cwd = readlinkSync(`/proc/${pid}/cwd`)
        const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
        if (!args[0]) {
          hidden = true
          continue
        }
        if (args.slice(1).some((arg) => arg && entries.has(resolve(cwd, arg))))
          return 'Pinto test process'
      } catch {
        hidden = true
      }
    }
  }
  return hidden ? 'unknown' : 'something else'
}

export function reportDefaultPortListener() {
  let category = 'unknown'
  try {
    category = listenerCategory()
  } catch {
    // Diagnostics are best-effort and never decide the test result.
  }
  console.error(`Port 443 listener: ${category}`)
}

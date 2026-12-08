import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const PUBLIC_STUN = [{ urls: 'stun:stun.l.google.com:19302' }]
const TOKEN_URL = 'https://api.twilio.com/2010-04-01/Accounts/AC123/Tokens.json'

interface Outcome {
  missing: string | undefined
  servers?: unknown
  second?: unknown
  both?: unknown[]
  fetchCalls: number
  firstUrl?: unknown
  firstInit?: { method?: string; headers?: unknown }
  firstBody?: string
  errors: string[]
  elapsedMs?: number
  refreshedAfter?: string[]
}

/**
 * Runs one scenario in a child process, which loads the module fresh with
 * the given Twilio environment and flushes its coverage on exit.
 */
function run(scenario: string, env: NodeJS.ProcessEnv = {}): Outcome {
  const childEnv = { ...process.env }
  delete childEnv.NODE_TEST_CONTEXT
  delete childEnv.TWILIO_ACCOUNT_SID
  delete childEnv.TWILIO_AUTH_TOKEN
  Object.assign(childEnv, env)
  const child = spawnSync(
    process.execPath,
    ['test/ice-servers-case.helper.ts', scenario],
    { cwd: root, env: childEnv, encoding: 'utf8', timeout: 30_000 }
  )
  const line = child.stdout.split('\n').find((l) => l.startsWith('RESULT '))
  assert.ok(
    child.status === 0 && line,
    `scenario ${scenario} failed: ${child.stderr}`
  )
  return JSON.parse(line.slice('RESULT '.length)) as Outcome
}

void test('without Twilio credentials, returns a public STUN server', () => {
  const out = run('no-creds')
  assert.deepEqual(out.servers, PUBLIC_STUN)
  assert.equal(out.fetchCalls, 0)
  assert.equal(out.missing, undefined)
})

void test('needs both the Twilio account SID and auth token', () => {
  const sidOnly = run('sid-only', { TWILIO_ACCOUNT_SID: 'AC123' })
  assert.deepEqual(sidOnly.servers, PUBLIC_STUN)
  assert.equal(sidOnly.fetchCalls, 0)
  assert.equal(sidOnly.missing, 'TWILIO_AUTH_TOKEN')

  const tokenOnly = run('token-only', {
    TWILIO_ACCOUNT_SID: '',
    TWILIO_AUTH_TOKEN: 'token'
  })
  assert.deepEqual(tokenOnly.servers, PUBLIC_STUN)
  assert.equal(tokenOnly.fetchCalls, 0)
  assert.equal(tokenOnly.missing, 'TWILIO_ACCOUNT_SID')
})

void test('asks Twilio for a token and returns its STUN and TURN servers', () => {
  const out = run('success', {
    TWILIO_ACCOUNT_SID: 'AC123',
    TWILIO_AUTH_TOKEN: 'token'
  })
  assert.deepEqual(out.servers, [
    { urls: 'stun:global.stun.twilio.com:3478' },
    {
      urls: 'turn:global.turn.twilio.com:3478?transport=udp',
      username: 'user',
      credential: 'secret'
    }
  ])
  assert.equal(out.missing, undefined)
  assert.equal(out.firstUrl, TOKEN_URL)
  const init = out.firstInit
  assert.ok(init, 'fetch received init')
  assert.equal(init.method, 'POST')
  assert.deepEqual(init.headers, {
    Authorization: `Basic ${Buffer.from('AC123:token').toString('base64')}`
  })
  assert.equal(out.firstBody, 'Ttl=3600')
  // The second call reused the cached servers
  assert.deepEqual(out.second, out.servers)
  assert.equal(out.fetchCalls, 1)
})

void test('refreshes the servers once their lifetime halves', () => {
  const out = run('cache-expiry', {
    TWILIO_ACCOUNT_SID: 'AC123',
    TWILIO_AUTH_TOKEN: 'token'
  })
  assert.equal(out.fetchCalls, 2)
})

void test('concurrent cold calls share one upstream fetch', () => {
  const out = run('concurrent', {
    TWILIO_ACCOUNT_SID: 'AC123',
    TWILIO_AUTH_TOKEN: 'token'
  })
  assert.equal(out.fetchCalls, 1)
  assert.deepEqual(out.both?.[0], out.both?.[1])
})

void test('falls back to STUN when Twilio answers with an error', () => {
  const out = run('error-status', {
    TWILIO_ACCOUNT_SID: 'AC123',
    TWILIO_AUTH_TOKEN: 'wrong'
  })
  assert.deepEqual(out.servers, PUBLIC_STUN)
  assert.equal(out.errors.length, 1)
  assert.match(out.errors[0], /Could not get ICE servers from Twilio/)
  assert.match(out.errors[0], /Twilio responded with 401/)
  // The fallback is cached briefly, so the next call reuses it
  assert.deepEqual(out.second, PUBLIC_STUN)
  assert.equal(out.fetchCalls, 1)
})

void test('falls back to STUN when Twilio cannot be reached', () => {
  const out = run('fetch-rejects', {
    TWILIO_ACCOUNT_SID: 'AC123',
    TWILIO_AUTH_TOKEN: 'token'
  })
  assert.deepEqual(out.servers, PUBLIC_STUN)
  assert.equal(out.errors.length, 1)
})

void test('an empty token answer falls back to the public STUN server', () => {
  const out = run('empty', {
    TWILIO_ACCOUNT_SID: 'AC123',
    TWILIO_AUTH_TOKEN: 'token'
  })
  assert.deepEqual(out.servers, PUBLIC_STUN)
  assert.deepEqual(out.second, PUBLIC_STUN)
  assert.equal(out.fetchCalls, 1)
})

void test('a non-numeric token lifetime refreshes on a short fixed deadline', () => {
  const out = run('nan-ttl', {
    TWILIO_ACCOUNT_SID: 'AC123',
    TWILIO_AUTH_TOKEN: 'token'
  })
  assert.deepEqual(out.servers, [
    { urls: 'stun:global.stun.twilio.com:3478' },
    {
      urls: 'turn:global.turn.twilio.com:3478?transport=udp',
      username: 'user',
      credential: 'secret'
    }
  ])
  // The next call right away still reuses the cached servers
  assert.deepEqual(out.second, out.servers)
  assert.equal(out.fetchCalls, 1)
})

void test(
  'a Twilio fetch that never answers falls back to STUN',
  // A reverted or missing abort must fail finitely here, not hang the suite
  { timeout: 15_000 },
  () => {
    const out = run('timeout', {
      TWILIO_ACCOUNT_SID: 'AC123',
      TWILIO_AUTH_TOKEN: 'token'
    })
    assert.deepEqual(out.servers, PUBLIC_STUN)
    // The promised bound is 5s: it must not fall back much earlier either
    assert.ok(
      (out.elapsedMs ?? 0) >= 4_000,
      `fell back after ${String(out.elapsedMs)}ms`
    )
  }
)

void test('wall-clock steps never change when credentials refresh', () => {
  const out = run('wall-clock', {
    TWILIO_ACCOUNT_SID: 'AC123',
    TWILIO_AUTH_TOKEN: 'token'
  })
  assert.deepEqual(out.refreshedAfter, ['held', 'refreshed', 'held'])
})

/**
 * Runs one getIceServers scenario in its own process so the module loads
 * fresh with the scenario's Twilio environment, then prints the outcome as
 * one JSON line for the parent test to assert on. Exiting normally flushes
 * this process's coverage, which the test runner merges.
 */
import { mock } from 'node:test'
import {
  getIceServers,
  missingTwilioSetting,
  type IceServer
} from '../src/ice-servers.ts'

const scenario = process.argv[2]

/** A Twilio token response, trimmed to the fields that matter */
function twilioToken(ttl: string, host = 'global') {
  return {
    ttl,
    ice_servers: [
      {
        url: `stun:${host}.stun.twilio.com:3478`,
        urls: `stun:${host}.stun.twilio.com:3478`
      },
      {
        url: `turn:${host}.turn.twilio.com:3478?transport=udp`,
        urls: `turn:${host}.turn.twilio.com:3478?transport=udp`,
        username: 'user',
        credential: 'secret'
      }
    ]
  }
}

interface Outcome {
  missing: string | undefined
  servers?: IceServer[]
  second?: IceServer[]
  both?: IceServer[][]
  fetchCalls?: number
  firstUrl?: unknown
  firstInit?: unknown
  firstBody?: string
  errors?: string[]
  elapsedMs?: number
  refreshedAfter?: string[]
}

const out: Outcome = { missing: missingTwilioSetting() }
let fetchCalls = 0
let firstUrl: unknown
let firstInit: unknown
let firstBody: string | undefined
const errors: string[] = []
console.error = (...args: unknown[]) => {
  errors.push(args.map(String).join(' '))
}

function stubFetch(impl: () => Promise<Response>): void {
  globalThis.fetch = (
    url: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    fetchCalls += 1
    firstUrl ??= url
    firstInit ??= init
    firstBody ??=
      init?.body instanceof URLSearchParams ? init.body.toString() : undefined
    return impl()
  }
}

switch (scenario) {
  case 'no-creds':
  case 'sid-only':
  case 'token-only': {
    stubFetch(() => Promise.reject(new Error('fetch must not be called')))
    out.servers = await getIceServers()
    break
  }
  case 'success': {
    stubFetch(() => Promise.resolve(Response.json(twilioToken('86400'))))
    out.servers = await getIceServers()
    // A second call within the token lifetime reuses the cached servers
    out.second = await getIceServers()
    break
  }
  case 'cache-expiry': {
    stubFetch(() =>
      Promise.resolve(Response.json(twilioToken('0', `h${String(fetchCalls)}`)))
    )
    out.servers = await getIceServers()
    // A ttl of zero expires immediately, so the next call asks again
    out.second = await getIceServers()
    break
  }
  case 'concurrent': {
    stubFetch(() => Promise.resolve(Response.json(twilioToken('86400'))))
    // Two cold calls share the one upstream fetch
    out.both = await Promise.all([getIceServers(), getIceServers()])
    break
  }
  case 'error-status': {
    stubFetch(() =>
      Promise.resolve(
        Response.json({ message: 'Authenticate' }, { status: 401 })
      )
    )
    out.servers = await getIceServers()
    // The fallback is cached briefly, so the next call reuses it
    out.second = await getIceServers()
    break
  }
  case 'fetch-rejects': {
    stubFetch(() => Promise.reject(new TypeError('fetch failed')))
    out.servers = await getIceServers()
    break
  }
  case 'empty': {
    stubFetch(() =>
      Promise.resolve(Response.json({ ttl: '86400', ice_servers: [] }))
    )
    out.servers = await getIceServers()
    // The empty answer falls back and the fallback is cached briefly
    out.second = await getIceServers()
    break
  }
  case 'nan-ttl': {
    stubFetch(() => Promise.resolve(Response.json(twilioToken('forever'))))
    out.servers = await getIceServers()
    // A non-numeric ttl refreshes on the short fixed deadline, so the next
    // call right away still reuses the cached servers
    out.second = await getIceServers()
    break
  }
  case 'timeout': {
    globalThis.fetch = (
      _url: string | URL | Request,
      init?: RequestInit
    ): Promise<Response> => {
      fetchCalls += 1
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason as Error)
        })
      })
    }
    // Real 5-second wait: AbortSignal.timeout uses its own timer, which
    // does not hold the event loop open by itself in a bare child
    const keepAlive = setInterval(() => {}, 1_000)
    const started = performance.now()
    out.servers = await getIceServers()
    out.elapsedMs = performance.now() - started
    clearInterval(keepAlive)
    break
  }
  case 'wall-clock': {
    let mono = 0
    let wall = 0
    mock.method(performance, 'now', () => mono)
    mock.method(Date, 'now', () => wall)
    stubFetch(() =>
      Promise.resolve(
        Response.json(twilioToken('100', fetchCalls === 1 ? 'first' : 'second'))
      )
    )
    const refreshedAfter: string[] = []
    const first = await getIceServers()
    // A backward wall step must not extend credentials past their deadline
    wall = -1_000_000
    mono = 49_999
    await getIceServers()
    refreshedAfter.push(fetchCalls === 1 ? 'held' : 'refreshed')
    mono = 50_000
    const second = await getIceServers()
    refreshedAfter.push(fetchCalls === 2 ? 'refreshed' : 'held')
    // A forward wall step must not discard a still-valid cache either
    wall = 10_000_000
    mono = 99_999
    const again = await getIceServers()
    refreshedAfter.push(again === second ? 'held' : 'other')
    out.refreshedAfter = refreshedAfter
    out.servers = first
    break
  }
  default:
    throw new Error(`unknown scenario: ${scenario}`)
}

out.fetchCalls = fetchCalls
out.firstUrl = firstUrl
out.firstInit = firstInit
if (firstBody !== undefined) out.firstBody = firstBody
out.errors = errors
process.stdout.write(`RESULT ${JSON.stringify(out)}\n`)
process.exit(0)

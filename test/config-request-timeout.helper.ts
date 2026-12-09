import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { after, afterEach, before } from 'node:test'
import type { Browser, BrowserContext, Page } from 'playwright'
import { launchBrowser, startServer, type Server } from './helpers.ts'

// Shared setup for the /config budget regression tests, which are split across
// three files so their long waits run in parallel processes. Importing this
// module registers the server, browser and cleanup hooks for the importing file.
//
// Regression tests for the 10-second /config budget (the r2 held-config
// facet). A per-test stall proxy sits between the page and the
// real server and shapes only the /config response; every other route and
// every upgrade is tunneled unchanged.

type Stall =
  | { kind: 'hold-headers' } // never answer /config at all
  | { kind: 'stall-body' } // send headers and one chunk, never end
  | { kind: 'delay'; ms: number } // buffer the real answer, send it ms late
  | { kind: 'slow-body'; ms: number } // headers now, body completes ms late
  | { kind: 'refuse' } // destroy the /config connection (network failure)
  | { kind: 'status'; code: number; body: string } // fixed HTTP error
  | { kind: 'body'; body: string } // immediate fixed 200 body

export const TIMEOUT_TEXT =
  'Pinto hit an error: Uncaught Error: Connection settings could not be loaded (no answer within 10 seconds).'
export const ERROR_PREFIX = 'Pinto hit an error:'
// Exact pre-change visible output for the pass-through cases; asserting
// byte equality proves the fix does not change that output.
export const REFUSED_TEXT =
  'Pinto hit an error: Uncaught TypeError: Failed to fetch'
// The config request no longer blocks module evaluation, so a parse failure
// surfaces as the real SyntaxError instead of the sanitized module-eval text
export const BAD_JSON_TEXT =
  'Pinto hit an error: Uncaught SyntaxError: Unexpected token \'h\', "this is not json" is not valid JSON'
// The page renders before the config answer lands; a failed or late
// answer leaves this status with Join disabled
export const IDLE_STATUS = 'Press Join to start the call'

let server: Server | undefined
let browser: Browser | undefined
const contexts: BrowserContext[] = []
const proxies: http.Server[] = []

function ready<T>(resource: T | undefined, name: string): T {
  assert.ok(resource, `${name} setup did not complete`)
  return resource
}

before(async () => {
  ;[server, browser] = await Promise.all([startServer(), launchBrowser()])
})
after(async () => {
  await browser?.close()
  await server?.stop()
})
afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.close()))
  await Promise.all(
    proxies.splice(0).map(
      (proxy) =>
        new Promise<void>((resolve) => {
          proxy.close(() => {
            resolve()
          })
        })
    )
  )
})

function handleConfig(
  stall: Stall,
  target: number,
  req: http.IncomingMessage,
  res: http.ServerResponse
) {
  switch (stall.kind) {
    case 'hold-headers':
      return // never answer
    case 'stall-body':
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"iceServers": [')
      return // never end the body
    case 'refuse':
      res.socket?.destroy()
      return
    case 'status':
      res.writeHead(stall.code, { 'content-type': 'text/plain' })
      res.end(stall.body)
      return
    case 'body':
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(stall.body)
      return
    case 'slow-body': {
      const up = http.request(
        {
          host: '127.0.0.1',
          port: target,
          path: req.url,
          method: req.method,
          headers: req.headers
        },
        (ur) => {
          const chunks: Buffer[] = []
          ur.on('data', (chunk: Buffer) => chunks.push(chunk))
          ur.on('end', () => {
            const body = Buffer.concat(chunks)
            const half = Math.ceil(body.length / 2)
            res.writeHead(ur.statusCode ?? 502, ur.headers)
            res.write(body.subarray(0, half)) // first half arrives now
            setTimeout(() => {
              res.end(body.subarray(half)) // body completes ms late
            }, stall.ms)
          })
        }
      )
      up.on('error', () => {
        res.statusCode = 502
        res.end()
      })
      req.pipe(up)
      return
    }
    case 'delay': {
      const up = http.request(
        {
          host: '127.0.0.1',
          port: target,
          path: req.url,
          method: req.method,
          headers: req.headers
        },
        (ur) => {
          const chunks: Buffer[] = []
          ur.on('data', (chunk: Buffer) => chunks.push(chunk))
          ur.on('end', () => {
            setTimeout(() => {
              res.writeHead(ur.statusCode ?? 502, ur.headers)
              res.end(Buffer.concat(chunks))
            }, stall.ms)
          })
        }
      )
      up.on('error', () => {
        res.statusCode = 502
        res.end()
      })
      req.pipe(up)
      return
    }
  }
}

/** A proxy that shapes only /config; everything else tunnels to the server */
export async function startStallProxy(stall: Stall): Promise<number> {
  const target = Number(new URL(ready(server, 'server').url).port)
  const proxy = http.createServer((req, res) => {
    if (req.url?.startsWith('/config') === true) {
      handleConfig(stall, target, req, res)
      return
    }
    const up = http.request(
      {
        host: '127.0.0.1',
        port: target,
        path: req.url,
        method: req.method,
        headers: req.headers
      },
      (ur) => {
        res.writeHead(ur.statusCode ?? 502, ur.headers)
        ur.pipe(res)
      }
    )
    up.on('error', () => {
      res.statusCode = 502
      res.end()
    })
    req.pipe(up)
  })
  proxy.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(target, '127.0.0.1', () => {
      const requestHead =
        `${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}\r\n` +
        Object.entries(req.headers)
          .map(([key, value]) => `${key}: ${String(value)}`)
          .join('\r\n') +
        '\r\n\r\n'
      upstream.write(requestHead)
      if (head.length > 0) upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  proxies.push(proxy)
  return new Promise((resolve) => {
    proxy.listen(0, '127.0.0.1', () => {
      const address = proxy.address()
      assert.ok(address !== null && typeof address === 'object')
      resolve(address.port)
    })
  })
}

export async function openRoomViaProxy(
  port: number,
  name: string
): Promise<Page> {
  const context = await ready(browser, 'browser').newContext({
    baseURL: `http://127.0.0.1:${String(port)}`
  })
  context.setDefaultTimeout(20_000)
  contexts.push(context)
  const page = await context.newPage()
  await page.goto(`/room/${encodeURIComponent(name)}`)
  return page
}

/** The page-error detail line, or null while no page error is shown */
export const errorDetail = (page: Page): Promise<string | null> =>
  page.evaluate(() => {
    const box = document.getElementById('error') as HTMLElement
    if (box.hidden) return null
    const detail = box.querySelector('#page-error h2')
    return detail === null ? null : detail.textContent
  })

export const joinEnabled = (page: Page): Promise<boolean> =>
  page.evaluate(
    () => !(document.getElementById('call') as HTMLButtonElement).disabled
  )

export const statusText = (page: Page): Promise<string> =>
  page.evaluate(
    () => (document.getElementById('status') as HTMLElement).textContent
  )

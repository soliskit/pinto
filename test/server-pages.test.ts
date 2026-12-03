import assert from 'node:assert/strict'
import http from 'node:http'
import { after, before, describe, test } from 'node:test'
import { startServer, type Server } from './helpers.ts'

/** Raw path requests: fetch() and new URL() normalize `/room/..` away. */
function rawGet(
  server: Server,
  path: string
): Promise<{
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}> {
  const { hostname, port } = new URL(server.url)
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path, method: 'GET' }, (res) => {
      let body = ''
      res.setEncoding('utf8').on('data', (chunk: string) => {
        body += chunk
      })
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

void describe('room-name refusal at the server edge', () => {
  let server: Server
  before(async () => {
    server = await startServer()
  })
  after(async () => {
    await server.stop()
  })

  void test('a raw dot-only room name is refused with its reason', async () => {
    for (const dots of ['..', '...']) {
      const response = await rawGet(server, `/room/${dots}`)
      assert.equal(response.status, 404)
      assert.match(
        response.body,
        new RegExp(`"${dots.replace(/\./g, '\\.')}" is not a valid room name`)
      )
    }
  })

  void test('an encoded dot-only room name is refused the same way', async () => {
    const response = await rawGet(server, '/room/%2E%2E')
    assert.equal(response.status, 404)
    assert.match(response.body, /".." is not a valid room name/)
  })

  void test('a malformed escape falls through to the framework 400', async () => {
    const response = await rawGet(server, '/room/%E0%A4%A')
    assert.equal(response.status, 400)
    assert.doesNotMatch(response.body, /not a valid room name/)
  })
})

void describe('socket sources in the page policy', () => {
  void test('a deployed hostname shapes the policy', async () => {
    const server = await startServer({
      RENDER_EXTERNAL_HOSTNAME: 'pinto.example.com'
    })
    try {
      const response = await fetch(`${server.url}/`)
      const csp = response.headers.get('content-security-policy') ?? ''
      assert.match(csp, /connect-src 'self' wss:\/\/pinto\.example\.com/)
      assert.doesNotMatch(csp, /ws:\/\/localhost/)
    } finally {
      await server.stop()
    }
  })

  void test('a malformed deployed hostname reaches no header', async () => {
    const server = await startServer({ RENDER_EXTERNAL_HOSTNAME: 'Bad Host!' })
    try {
      const response = await fetch(`${server.url}/`)
      const csp = response.headers.get('content-security-policy') ?? ''
      assert.doesNotMatch(csp, /wss:/)
      assert.doesNotMatch(csp, /Bad Host/)
    } finally {
      await server.stop()
    }
  })

  void test('without a deployed hostname both loopback names are listed', async () => {
    const server = await startServer()
    try {
      const port = new URL(server.url).port
      const response = await fetch(`${server.url}/`)
      const csp = response.headers.get('content-security-policy') ?? ''
      assert.match(csp, new RegExp(`ws://localhost:${port}`))
      assert.match(csp, new RegExp(`ws://127\\.0\\.0\\.1:${port}`))
    } finally {
      await server.stop()
    }
  })
})

void describe('the vendored PeerJS client', () => {
  let server: Server
  before(async () => {
    server = await startServer()
  })
  after(async () => {
    await server.stop()
  })

  void test('is served from the package, not the network', async () => {
    const response = await fetch(`${server.url}/vendor/peerjs.min.js`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /javascript/)
    assert.ok((await response.text()).length > 10_000)
  })
})

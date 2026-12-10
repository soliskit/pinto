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

  void test('a room name outside the rule is refused with its reason before the page opens', async () => {
    const reason =
      'Room names can use letters (A-Z), numbers, spaces and dashes, up to 40 characters.'
    for (const address of [
      "/room/bob's%20room",
      '/room/bad%2Fname',
      '/room/garden%2F',
      '/room/a/b',
      '/room/caf%C3%A9',
      '/room/%20%20',
      '/room/',
      `/room/${'a'.repeat(41)}`,
      '/ROOM/bad%2Fname?x=1'
    ]) {
      const response = await rawGet(server, address)
      assert.equal(response.status, 404, address)
      assert.equal(response.body, reason, address)
      assert.match(String(response.headers['content-type']), /^text\/plain/)
    }
  })

  void test('a room name inside the rule still opens the room page', async () => {
    for (const address of [
      '/room/garden',
      '/room/garden/',
      '/room/my%20room?x=1',
      '/room/Garden-1',
      `/room/${'a'.repeat(40)}`,
      '/room/%20garden%20'
    ]) {
      const response = await rawGet(server, address)
      assert.equal(response.status, 200, address)
      assert.match(response.body, /<title>/i, address)
    }
  })

  void test('a malformed escape gets a plain 400 with no error text', async () => {
    for (const address of [
      '/room/%E0%A4%A',
      '/room/%',
      '/index.html%E0%A4%A'
    ]) {
      const response = await rawGet(server, address)
      assert.equal(response.status, 400)
      assert.equal(response.body, 'The address has a malformed percent escape.')
    }
  })
})

void describe('page addresses', () => {
  let server: Server
  before(async () => {
    server = await startServer()
  })
  after(async () => {
    await server.stop()
  })

  void test('every way of writing a page address carries the page policy', async () => {
    for (const path of [
      '/',
      '/index.html',
      '//index.html',
      '/%69ndex.html',
      '/room/lobby',
      '/room/%6Cobby',
      '/room/lobby/',
      '/ROOM/lobby'
    ]) {
      const response = await rawGet(server, path)
      assert.equal(response.status, 200, path)
      assert.match(
        String(response.headers['content-security-policy']),
        /default-src 'none'/,
        path
      )
      assert.equal(response.headers['x-content-type-options'], 'nosniff', path)
      assert.equal(response.headers['x-frame-options'], 'DENY', path)
    }
  })

  void test('the room page file name goes to the home page however it is written', async () => {
    for (const path of [
      '/room.html',
      '/ROOM.HTML',
      '//room.html',
      '/room%2Ehtml',
      '/room.%68tml',
      '/%72oom.html',
      '/room/..%2froom.html',
      '/room/%2e%2e%2froom.html'
    ]) {
      const response = await rawGet(server, path)
      assert.equal(response.status, 302, path)
      assert.equal(response.headers.location, '/', path)
    }
  })

  void test('a room name that only looks like the file name still reaches the room page', async () => {
    const response = await rawGet(server, '/room/room-html')
    assert.equal(response.status, 200)
    assert.match(response.body, /<title>/)
  })

  void test('a room name with a dot is refused as a bad name', async () => {
    const response = await rawGet(server, '/room/room.html')
    assert.equal(response.status, 404)
    assert.match(response.body, /^Room names can use letters/)
  })

  void test('an upper-case page file name answers without a path in the body', async () => {
    const response = await rawGet(server, '/INDEX.HTML')
    assert.equal(response.status, 404)
    assert.doesNotMatch(response.body, /ENOENT|\/public\//)
  })

  void test('the style sheet stays outside the page policy', async () => {
    const response = await rawGet(server, '/style.css')
    assert.equal(response.headers['content-security-policy'], undefined)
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

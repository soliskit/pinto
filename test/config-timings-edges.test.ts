import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { io } from 'socket.io-client'
import { type Page } from 'playwright'
import {
  eventually,
  launchBrowser,
  startServer,
  type Server
} from './helpers.ts'

// Edge cases for the /config timings code in room.js. The suite's other
// tests always see either valid shortened timings or none, so the guard
// branches need payloads of their own, served by intercepting the page's
// /config request - no server support for a bad payload is needed.

// Holds a room with the page's own id so every join attempt is refused
// and the page's retry cadence can be observed. Teardown is registered
// the moment each resource exists, so a failure anywhere cannot leak one.
async function occupyRoom(
  t: TestContext,
  server: Server,
  page: Page
): Promise<void> {
  const squatter = io(server.url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false
  })
  t.after(() => {
    void squatter.disconnect()
  })
  await new Promise<void>((resolve, reject) => {
    squatter.once('connect', () => {
      resolve()
    })
    squatter.once('connect_error', reject)
  })
  // The page picks its own id; fixing it tells the test who the page is
  const peerId = randomUUID()
  await page.addInitScript((id) => {
    crypto.randomUUID = () => id
  }, peerId)
  await page.goto('/room/taken')
  await page.locator('#call:enabled').waitFor()
  squatter.emit('join-room', 'taken', peerId)
  await server.waitForOutput(`user: ${peerId} - joined: taken`)
}

void test('valid timings drive the shortened join retry cadence', async (t) => {
  // Teardown is registered the moment each resource exists, so a
  // failure anywhere cannot leak one
  const server = await startServer()
  t.after(async () => {
    await server.stop()
  })
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({ baseURL: server.url })
  context.setDefaultTimeout(10_000)
  const page = await context.newPage()
  await occupyRoom(t, server, page)

  await page.click('#call')
  // The shortened 200ms retry cadence gives up in about a second; the
  // production 2s cadence would keep the button off Join for about
  // eight. The 5s ceiling sits between the two.
  await eventually(
    async () => (await page.locator('#call').textContent()) === 'Join',
    true,
    5_000
  )
})

// Asserts that a page served a bogus joinRetryMs keeps the production
// 2-second retry cadence: at 1.5s it is still inside its first retry gap,
// where a page that accepted the value would already have given up
async function assertProductionJoinCadence(
  t: TestContext,
  joinRetryMs: unknown
): Promise<void> {
  const server = await startServer()
  t.after(async () => {
    await server.stop()
  })
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({ baseURL: server.url })
  context.setDefaultTimeout(10_000)
  await context.route('**/config', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        iceServers: [],
        timings: { joinRetryMs, requestTimeoutMs: 500 }
      })
    })
  })
  const page = await context.newPage()
  await occupyRoom(t, server, page)

  await page.click('#call')
  await sleep(1_500)
  assert.notEqual(await page.locator('#call').textContent(), 'Join')
}

void test('a negative timing value falls back to the production cadence', async (t) => {
  await assertProductionJoinCadence(t, -1)
})

void test('a non-number timing value falls back to the production cadence', async (t) => {
  await assertProductionJoinCadence(t, '200')
})

void test('malformed config payloads fall back to production timings', async (t) => {
  const server = await startServer()
  t.after(async () => {
    await server.stop()
  })
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({ baseURL: server.url })
  context.setDefaultTimeout(10_000)
  // Configs the guards must fall back on, not throw: no object at all,
  // and timings that are not an object or are null. A null whole config is
  // out of scope: the page reads its iceServers later either way.
  for (const body of [
    JSON.stringify('nope'),
    JSON.stringify({ timings: 'nope' }),
    JSON.stringify({ timings: null })
  ]) {
    const page = await context.newPage()
    const pageErrors: Error[] = []
    page.on('pageerror', (error) => pageErrors.push(error))
    await page.route('**/config', async (route) => {
      await route.fulfill({ contentType: 'application/json', body })
    })
    await page.goto('/room/plain')
    await page.locator('#call:enabled').waitFor()
    assert.deepEqual(pageErrors, [])
    await page.close()
  }
})

void test('a failed config response surfaces as an error', async (t) => {
  const server = await startServer()
  t.after(async () => {
    await server.stop()
  })
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({ baseURL: server.url })
  context.setDefaultTimeout(10_000)
  const page = await context.newPage()
  const pageErrors: Error[] = []
  page.on('pageerror', (error) => pageErrors.push(error))
  // The body stays valid JSON, so only the status check can fail
  await page.route('**/config', async (route) => {
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ iceServers: [], timings: {} })
    })
  })
  await page.goto('/room/plain')
  await eventually(async () => await Promise.resolve(pageErrors.length), 1)
  assert.match(
    pageErrors[0].message,
    /Connection settings could not be loaded \(500\)\./
  )
})

// The socket opens with the fallback backoff so the first paint does not wait
// for /config; the served timings must then replace that backoff on the live
// connection manager, both the delay and its ceiling.
void test('served transport timings replace the socket reconnect backoff', async (t) => {
  const server = await startServer()
  t.after(async () => {
    await server.stop()
  })
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({ baseURL: server.url })
  context.setDefaultTimeout(10_000)
  await context.route('**/config', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        iceServers: [],
        timings: { transportRetryDelayMs: 1234, transportRetryDelayMaxMs: 4321 }
      })
    })
  })
  const page = await context.newPage()
  await page.goto('/room/plain')
  // The module is already loaded by the page, so importing it by the same
  // address returns the page's own socket
  const backoff = async (): Promise<number[]> =>
    await page.evaluate(async () => {
      const address = '/room-pairing.js'
      const loaded = (await import(address)) as {
        socket: {
          io: { reconnectionDelay(): number; reconnectionDelayMax(): number }
        }
      }
      return [
        loaded.socket.io.reconnectionDelay(),
        loaded.socket.io.reconnectionDelayMax()
      ]
    })
  await eventually(backoff, [1234, 4321], 5_000)
})

// A page that is not a secure context has no crypto.randomUUID; its id must
// then come from the 32-hex-digit fallback, and the fallback must make a
// fresh id every call.
void test('a page without crypto.randomUUID builds its id from random bytes', async (t) => {
  const server = await startServer()
  t.after(async () => {
    await server.stop()
  })
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({ baseURL: server.url })
  context.setDefaultTimeout(10_000)
  await context.addInitScript(() => {
    Object.defineProperty(crypto, 'randomUUID', { value: undefined })
  })
  const page = await context.newPage()
  await page.goto('/room/plain')
  const ids = await page.evaluate(async () => {
    const address = '/room-pairing.js'
    const loaded = (await import(address)) as {
      selfId: string
      randomId(): string
    }
    return [loaded.selfId, loaded.randomId(), loaded.randomId()]
  })
  for (const id of ids) {
    assert.match(id, /^[0-9a-f]{32}$/)
  }
  assert.notEqual(ids[1], ids[2])
  // Bytes below 16 must keep their leading zero, so the id is always 32 digits
  const padded = await page.evaluate(async () => {
    const address = '/room-pairing.js'
    const loaded = (await import(address)) as { randomId(): string }
    crypto.getRandomValues = ((bytes: Uint8Array) => {
      bytes.forEach((_, index) => {
        bytes[index] = index
      })
      return bytes
    }) as typeof crypto.getRandomValues
    return loaded.randomId()
  })
  assert.equal(padded, '000102030405060708090a0b0c0d0e0f')
})

// Join waits for the server's settings: while the config answer is held the
// page is rendered and the socket is open, yet Join stays disabled until the
// answer lands.
void test('Join stays disabled until the config answer lands', async (t) => {
  const server = await startServer()
  t.after(async () => {
    await server.stop()
  })
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext({ baseURL: server.url })
  context.setDefaultTimeout(10_000)
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await context.route('**/config', async (route) => {
    await held
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ iceServers: [], timings: {} })
    })
  })
  const page = await context.newPage()
  await page.goto('/room/plain')
  await sleep(1_000)
  assert.equal(await page.locator('#call').isDisabled(), true)
  release()
  await page.locator('#call:enabled').waitFor()
})

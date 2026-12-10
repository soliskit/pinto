import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eventually } from './helpers.ts'
import { image } from './room-fixtures.ts'
import {
  BAD_JSON_TEXT,
  ERROR_PREFIX,
  errorDetail,
  joinEnabled,
  openRoomViaProxy,
  startStallProxy,
  statusText
} from './config-request-timeout.helper.ts'

void test('a slow in-budget /config (simulated cold relay fallback) still initializes the page', async () => {
  // Simulated: the proxy holds a valid answer for 5.5 s, the shape of a cold
  // config that waited out the server's own 5 s relay-fetch timeout. This is
  // not a real upstream fallback run.
  const port = await startStallProxy({ kind: 'delay', ms: 5_500 })
  const page = await openRoomViaProxy(port, 'slow-fallback')
  await eventually(
    () => statusText(page),
    'Press Join to start the call',
    20_000
  )
  await eventually(() => joinEnabled(page), true, 20_000)
  assert.equal(await errorDetail(page), null)
})

void test('a normal /config initializes the page (control)', async () => {
  const port = await startStallProxy({ kind: 'delay', ms: 0 })
  const page = await openRoomViaProxy(port, 'normal-config')
  await eventually(
    () => statusText(page),
    'Press Join to start the call',
    20_000
  )
  await eventually(() => joinEnabled(page), true, 20_000)
  assert.equal(await errorDetail(page), null)
})

void test('a /config HTTP error keeps its existing message', async () => {
  const port = await startStallProxy({ kind: 'status', code: 500, body: 'x' })
  const page = await openRoomViaProxy(port, 'error-config')
  await eventually(
    () => errorDetail(page),
    'Pinto hit an error: Uncaught Error: Connection settings could not be loaded (500).',
    20_000
  )
  assert.equal(await joinEnabled(page), false)
})

void test('a malformed /config body keeps its original error, not the timeout wording', async () => {
  const port = await startStallProxy({ kind: 'body', body: 'this is not json' })
  const page = await openRoomViaProxy(port, 'bad-json-config')
  await eventually(
    async () => (await errorDetail(page))?.startsWith(ERROR_PREFIX) ?? false,
    true,
    20_000
  )
  const detail = await errorDetail(page)
  assert.equal(detail, BAD_JSON_TEXT) // the real parse error now, not the sanitized text
  assert.equal(await joinEnabled(page), false)
})

void test('a photo that decodes clears only the photo warning, not a page error', async () => {
  const port = await startStallProxy({ kind: 'status', code: 500, body: 'x' })
  const page = await openRoomViaProxy(port, 'page-error-and-photo')
  await eventually(
    () => errorDetail(page),
    'Pinto hit an error: Uncaught Error: Connection settings could not be loaded (500).',
    20_000
  )
  const headings = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('#error h1')].map((h) => h.textContent)
    )
  await page.setInputFiles('#photo', {
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('not an image')
  })
  await eventually(headings, ['Page error', 'Photo'], 20_000)
  await page.setInputFiles('#photo', image('blue', 100, 50))
  await eventually(headings, ['Page error'], 20_000)
  // The cleared warning can show again
  await page.setInputFiles('#photo', {
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('not an image')
  })
  await eventually(headings, ['Page error', 'Photo'], 20_000)
  assert.equal(
    await page.evaluate(
      () => (document.getElementById('error') as HTMLElement).hidden
    ),
    false
  )
})

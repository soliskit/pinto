import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eventually } from './helpers.ts'
import {
  ERROR_PREFIX,
  IDLE_STATUS,
  errorDetail,
  joinEnabled,
  openRoomViaProxy,
  REFUSED_TEXT,
  startStallProxy,
  statusText,
  TIMEOUT_TEXT
} from './config-request-timeout.helper.ts'

void test('a /config that never answers times out with a named error and Join stays disabled', async () => {
  const port = await startStallProxy({ kind: 'hold-headers' })
  const page = await openRoomViaProxy(port, 'held-headers')
  await eventually(() => errorDetail(page), TIMEOUT_TEXT, 20_000)
  assert.equal(await joinEnabled(page), false)
  assert.equal(await statusText(page), IDLE_STATUS)
})

void test('a /config whose body stalls mid-response times out the same way', async () => {
  const port = await startStallProxy({ kind: 'stall-body' })
  const page = await openRoomViaProxy(port, 'stalled-body')
  await eventually(() => errorDetail(page), TIMEOUT_TEXT, 20_000)
  assert.equal(await joinEnabled(page), false)
  assert.equal(await statusText(page), IDLE_STATUS)
})

void test('a refused /config keeps its original failure, not the timeout wording', async () => {
  const port = await startStallProxy({ kind: 'refuse' })
  const page = await openRoomViaProxy(port, 'refused-config')
  await eventually(
    async () => (await errorDetail(page))?.startsWith(ERROR_PREFIX) ?? false,
    true,
    20_000
  )
  const detail = await errorDetail(page)
  assert.equal(detail, REFUSED_TEXT) // original TypeError, unchanged
  assert.equal(await joinEnabled(page), false)
})

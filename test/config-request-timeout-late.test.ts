import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eventually } from './helpers.ts'
import {
  errorDetail,
  IDLE_STATUS,
  joinEnabled,
  openRoomViaProxy,
  startStallProxy,
  statusText,
  TIMEOUT_TEXT
} from './config-request-timeout.helper.ts'

void test('a /config answered after the budget never initializes the page', async () => {
  const port = await startStallProxy({ kind: 'delay', ms: 12_000 })
  const page = await openRoomViaProxy(port, 'late-answer')
  await eventually(() => errorDetail(page), TIMEOUT_TEXT, 20_000)
  // The delayed valid answer arrives at ~12 s; give it room to (wrongly) act
  await page.waitForTimeout(3_000)
  assert.equal(await statusText(page), IDLE_STATUS)
  assert.equal(await joinEnabled(page), false)
  assert.equal(await errorDetail(page), TIMEOUT_TEXT)
})

void test('a /config whose body completes after the budget never initializes the page', async () => {
  // Headers arrive in budget; the body finishes at ~12 s, after the budget.
  const port = await startStallProxy({ kind: 'slow-body', ms: 12_000 })
  const page = await openRoomViaProxy(port, 'late-body')
  await eventually(() => errorDetail(page), TIMEOUT_TEXT, 20_000)
  await page.waitForTimeout(3_000)
  assert.equal(await statusText(page), IDLE_STATUS)
  assert.equal(await joinEnabled(page), false)
  assert.equal(await errorDetail(page), TIMEOUT_TEXT)
})

import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { io } from 'socket.io-client'
import type { Page } from 'playwright'
import { eventually } from '../helpers.ts'
import {
  join,
  openCaller,
  openRoom,
  server as sharedServer,
  ready
} from '../room-fixtures.ts'

/**
 * Known-defect diagnostics (migration plan phase 2). Each one asserted the
 * intended behavior of a defect while its fix was not approved yet, marked
 * todo; each fix's pull request removed the mark, so these now run as the
 * gating regression tests for the privacy and call-access fixes.
 */

/** The other people's videos a room page shows */
const remoteVideos = (page: Page) =>
  page.evaluate(() => document.querySelectorAll('#attendees video').length)

/** Reads a value for `ms` and fails if it ever stops equalling `expected` */
async function stays<T>(read: () => Promise<T>, expected: T, ms = 3_000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    assert.deepEqual(await read(), expected)
    await sleep(50)
  }
}

void test('Stop Video, Mute and Leave stop capture', async () => {
  const room = await openRoom('diag-capture')
  const states = async (kind: 'audio' | 'video') =>
    room.page.evaluate(
      (kind) =>
        window.recorded.mediaStreams
          .flatMap((stream) => stream.getTracks())
          .filter((track) => track.kind === kind)
          .map((track) => track.readyState),
      kind
    )
  const lastState = async (kind: 'audio' | 'video') =>
    (await states(kind)).at(-1)

  // Nothing is captured before joining
  assert.deepEqual(await states('audio'), [])
  assert.deepEqual(await states('video'), [])

  await join(room)
  await eventually(() => lastState('audio'), 'live', 3_000)

  await room.page.click('#camera') // Turn On Camera
  await eventually(() => lastState('video'), 'live', 3_000)

  await room.page.click('#camera') // Stop Video
  await eventually(() => lastState('video'), 'ended', 3_000)

  await room.page.click('#mute')
  await eventually(() => lastState('audio'), 'ended', 3_000)

  await room.page.click('#call') // Leave
  await eventually(
    async () => (await states('audio')).every((state) => state === 'ended'),
    true,
    3_000
  )
  await eventually(
    async () => (await states('video')).every((state) => state === 'ended'),
    true,
    3_000
  )
})

void test('a caller who never joined is not answered', async () => {
  const room = await openRoom('diag-stranger')
  await join(room)
  const caller = await openCaller()

  await caller.call(room.peerId)
  await stays(
    async () => [await caller.answered(), await remoteVideos(room.page)],
    [0, 0]
  )
})

void test('a stranger cannot end a call by joining and leaving as someone else', async () => {
  const a = await openRoom('diag-impersonation')
  await join(a)
  const b = await openRoom('diag-impersonation')
  await join(b)
  await eventually(() => remoteVideos(a.page), 1)
  await eventually(() => remoteVideos(b.page), 1)

  // A stranger joins the room over socket.io claiming b's peer id, then
  // leaves by disconnecting
  const stranger = io(ready(sharedServer, 'server').url)
  await new Promise<void>((resolve) =>
    stranger.on('connect', () => {
      resolve()
    })
  )
  stranger.emit('join-room', a.name, b.peerId)
  stranger.disconnect()

  await stays(
    async () => [await remoteVideos(a.page), await remoteVideos(b.page)],
    [1, 1],
    6_000
  )
})

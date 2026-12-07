// Served-bundle tripwires and camera track lifecycle checks.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { eventually } from './helpers.ts'
import {
  beforeJoining,
  controls,
  gatedCapture,
  inCall,
  join,
  openCaller,
  openRoom,
  ready,
  server,
  showsCamera
} from './room-fixtures.ts'

void test('the served socket.io bundle matches what room admission depends on', async () => {
  // Admission reads socket.io's internal sendBuffer for the Leave and
  // disconnect purges and the Manager's reconnect_failed for transport
  // exhaustion, so a bundle change must fail here and force a fresh look
  // at all of them. The pin is the served file, not the npm package
  const response = await fetch(
    `${ready(server, 'server').url}/socket.io/socket.io.min.js`
  )
  const hash = createHash('sha256')
    .update(Buffer.from(await response.arrayBuffer()))
    .digest('hex')
  assert.equal(
    hash,
    'd5d79a35039e860b32bdef4795528b05c2f788d4b2d9dacc913120e2878f7b3f'
  )
})

void test('the served pairing-library bundle matches what message retention depends on', async () => {
  // Retention hooks the pairing library's internals: _getMessages returns
  // a connection's retained messages and deletes them, getConnection looks
  // a live connection up by peer and connection IDs, the socket message
  // listener the constructor registered runs before the ledger's own, an
  // unanswered call's close() emits nothing, _removeConnection drops the
  // store with the connection, and answer() replays through the same
  // _getMessages extraction. A bundle change must fail here and force a
  // fresh look at all of them. The pin is the served file, not the npm
  // package
  const response = await fetch(
    `${ready(server, 'server').url}/vendor/peerjs.min.js`
  )
  const hash = createHash('sha256')
    .update(Buffer.from(await response.arrayBuffer()))
    .digest('hex')
  assert.equal(
    hash,
    '7604d8c31bec4f134b0d15c2d80b1d095ea18af005354f439f14291fcd7b4168'
  )
})

void test('the photo chooser is reached with Tab and opened from the keyboard', async () => {
  const { page } = await openRoom('photo-keyboard')
  const focused = () => page.evaluate(() => document.activeElement?.id)

  // Every control takes its turn, the photo chooser included
  const order: (string | undefined)[] = []
  for (let presses = 0; presses < 4; presses++) {
    await page.keyboard.press('Tab')
    order.push(await focused())
  }
  assert.deepEqual(order, ['mute', 'camera', 'call', 'photo'])

  // Its focus shows on the preview that opens it, in the page's text color
  assert.deepEqual(
    await page.evaluate(() => {
      const ring = getComputedStyle(document.querySelector('#self') as Element)
      return {
        style: ring.outlineStyle,
        width: ring.outlineWidth,
        inTextColor: ring.outlineColor === getComputedStyle(document.body).color
      }
    }),
    { style: 'solid', width: '2px', inTextColor: true }
  )

  // Enter and Space each open the file chooser
  for (const key of ['Enter', 'Space']) {
    const chooser = page.waitForEvent('filechooser')
    // A round trip first, so the chooser is watched before the key lands
    assert.equal(await focused(), 'photo')
    await page.keyboard.press(key)
    await chooser
  }

  // With the camera on there is no photo to choose, so Tab passes it by
  await page.click('#camera')
  await page.focus('#call')
  await page.keyboard.press('Tab')
  assert.notEqual(await focused(), 'photo')
})

void test('turning the camera back on captures a fresh track', async () => {
  const room = await openRoom('camera-re-on')
  await room.page.click('#camera') // Chosen before Join
  await join(room)
  await eventually(() => showsCamera(room.page), { self: true, sent: [] })

  await room.page.click('#camera') // Off: the live track is stopped
  await eventually(() => showsCamera(room.page), { self: false, sent: [] })

  await room.page.click('#camera') // On again: the ended track is replaced
  await eventually(() => showsCamera(room.page), { self: true, sent: [] })

  // One ended video track from the first capture, one live from the second
  const videoStates = () =>
    room.page.evaluate(() =>
      window.recorded.mediaStreams
        .flatMap((stream) => stream.getVideoTracks())
        .map((track) => track.readyState)
    )
  assert.deepEqual((await videoStates()).sort(), ['ended', 'live'])
})

void test('a caller receives one video track and one audio track from the room', async () => {
  const room = await openRoom('track-count')
  await join(room)
  const caller = await openCaller()
  await caller.join(room.name)
  await caller.page.evaluate((peerId) => {
    const call = window.caller.peer.call(peerId, window.caller.stream)
    call.on('stream', (stream) => {
      ;(window.caller as unknown as { received: string[] }).received = stream
        .getTracks()
        .map((track) => track.kind)
        .sort()
    })
  }, room.peerId)
  // What peers receive: one video track (camera or photo) and one audio
  // track (microphone or silence)
  await eventually(
    () =>
      caller.page.evaluate(
        () => (window.caller as unknown as { received?: string[] }).received
      ),
    ['audio', 'video'],
    15_000
  )
})

void test('a camera track stopped from outside the controls shows the camera as off', async () => {
  const name = 'camera-stopped'
  const room = await openRoom(name)
  await room.page.click('#camera') // Chosen before Join
  await join(room)
  await eventually(() => showsCamera(room.page), { self: true, sent: [] })

  // A stop from script fires no ended event; nothing else tells the page
  await room.page.evaluate(() => {
    for (const stream of window.recorded.mediaStreams)
      for (const track of stream.getVideoTracks()) track.stop()
  })
  await eventually(
    () => room.page.textContent('#camera'),
    'Turn On Camera',
    5_000
  )
  // Shown as off, with no error and the call otherwise as it was
  assert.deepEqual(await controls(room.page), inCall(name, '1st in the room'))
  assert.deepEqual(await showsCamera(room.page), { self: false, sent: [] })

  // Turn On Camera captures again
  await room.page.click('#camera')
  await eventually(() => showsCamera(room.page), { self: true, sent: [] })
})

void test('a camera that ends on its own shows as off at once, and the call gets the photo again', async () => {
  const a = await openRoom('camera-ended')
  const b = await openRoom('camera-ended')
  await a.page.click('#camera') // Chosen before Join
  await join(a)
  await join(b)
  await eventually(() => showsCamera(a.page), { self: true, sent: [true] })

  // A device that goes away ends the track and fires ended on it
  const label = await a.page.evaluate(() => {
    const track = window.recorded.media?.getVideoTracks()[0]
    track?.stop()
    track?.dispatchEvent(new Event('ended'))
    return document.getElementById('camera')?.textContent
  })
  assert.equal(label, 'Turn On Camera')
  await eventually(() => showsCamera(a.page), { self: false, sent: [false] })
})

void test('Leave keeps the camera choice: its stopped track is not taken for one that ended', async () => {
  const name = 'camera-kept'
  const room = await openRoom(name)
  await room.page.click('#camera') // Chosen before Join
  await join(room)
  await eventually(() => showsCamera(room.page), { self: true, sent: [] })

  await room.page.click('#call')
  // Longer than the page's one-second look for an ended camera
  await sleep(1_500)
  assert.deepEqual(await controls(room.page), {
    ...beforeJoining(name),
    camera: 'Turn Off Camera',
    photoInput: false,
    hint: ''
  })
})

void test('a camera turned off and on again is not taken for one that ended while its new grant is pending', async () => {
  const name = 'camera-regrant'
  const room = await openRoom(name, gatedCapture)
  const grant = () =>
    room.page.evaluate(async () => {
      for (const request of window.captureGate.splice(0))
        request.resolve(await window.realGetUserMedia(request.constraints))
    })
  await room.page.click('#camera') // Chosen before Join
  await join(room)
  await room.page.waitForFunction(() => window.captureGate.length === 2)
  await grant()
  await eventually(() => showsCamera(room.page), { self: true, sent: [] })

  await room.page.click('#camera') // Off: the live track is stopped
  await room.page.click('#camera') // On again: the new grant is held
  await room.page.waitForFunction(() => window.captureGate.length === 1)
  // Longer than the page's one-second look for an ended camera
  await sleep(1_500)

  await grant()
  await eventually(() => showsCamera(room.page), { self: true, sent: [] })
  assert.equal(await room.page.textContent('#camera'), 'Turn Off Camera')
})

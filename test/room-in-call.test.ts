// Room page checks once joined: calls, Leave and Join, and capture grants.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, test } from 'node:test'
import { type JSHandle } from 'playwright'
import { io } from 'socket.io-client'
import { eventually, startServer } from './helpers.ts'
import {
  allTrackStates,
  attendees,
  closedCalls,
  audioStates,
  beforeJoining,
  controls,
  gatedCapture,
  heldJoinAnswer,
  inCall,
  join,
  mediaFlow,
  newPage,
  openCaller,
  openRoom,
  ready,
  recordRoomCalls,
  server,
  showsCamera,
  status,
  withoutCamera
} from './room-fixtures.ts'

/** Opens the room page at an address the server would refuse, by serving the page of another room there */
async function pageServedAt(path: string) {
  const page = await newPage()
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      const stand = new URL('/room/stand-in', route.request().url()).href
      await route.fulfill({ response: await route.fetch({ url: stand }) })
    }
  )
  await page.goto(path)
  await page.locator('#call:enabled').waitFor()
  return page
}

void describe('in a call', () => {
  void test('Join joins the room, and Leave leaves it', async () => {
    const room = await openRoom('solo')
    await join(room)
    // The status settles after admission; poll instead of racing the render
    await eventually(
      () => controls(room.page),
      inCall('solo', '1st in the room')
    )

    const from = ready(server, 'server').output().length
    await room.page.click('#call')
    assert.deepEqual(await controls(room.page), beforeJoining('solo'))
    await ready(server, 'server').waitForOutput(
      `user: ${room.peerId} - left: solo`,
      from
    )
  })

  // The server refuses these addresses before the page opens, so the page
  // is served at the address by a route. This keeps the page's own handling
  // of a refusal reason checked, as a raw Socket.IO client would meet it.
  void test('a room name outside the room-name rule is refused with a shown reason', async () => {
    const page = await pageServedAt('/room/bad%2Fname')
    await page.click('#call')
    await page
      .locator('#error', {
        hasText:
          'Room names can use letters (A-Z), numbers, spaces and dashes, up to 40 characters.'
      })
      .waitFor()
    // The reason-carrying refusal is not retried: one refusal, not a storm
    await sleep(2_500)
    const refusals = ready(server, 'server')
      .output()
      .match(/refused: name outside the rule/g)
    assert.equal(refusals?.length, 1)
    // Back to not joined, with Join available and the reason shown
    assert.deepEqual(await controls(page), {
      ...beforeJoining('bad/name'),
      error:
        'Cannot join: Room names can use letters (A-Z), numbers, spaces and dashes, up to 40 characters.'
    })
  })

  void test('an encoded slash at the end of the address is still refused with a shown reason', async () => {
    // %2F is not link formatting: the name 'garden/' breaks the rule
    const page = await pageServedAt('/room/garden%2F')

    await page.click('#call')
    await page
      .locator('#error', {
        hasText:
          'Room names can use letters (A-Z), numbers, spaces and dashes, up to 40 characters.'
      })
      .waitFor()
    assert.deepEqual(await controls(page), {
      ...beforeJoining('garden/'),
      error:
        'Cannot join: Room names can use letters (A-Z), numbers, spaces and dashes, up to 40 characters.'
    })
  })

  void test('an encoded slash inside the address is refused, not folded into the name', async () => {
    // Only a trailing literal slash is link formatting; the decoded name
    // 'a/b' keeps its interior slash and breaks the room-name rule
    const page = await pageServedAt('/room/a%2Fb')

    await page.click('#call')
    await page
      .locator('#error', {
        hasText:
          'Room names can use letters (A-Z), numbers, spaces and dashes, up to 40 characters.'
      })
      .waitFor()
    assert.deepEqual(await controls(page), {
      ...beforeJoining('a/b'),
      error:
        'Cannot join: Room names can use letters (A-Z), numbers, spaces and dashes, up to 40 characters.'
    })
  })

  void test('a trailing slash in the room address opens the same room', async () => {
    // A copied link can carry one final slash; openRoom cannot navigate
    // to one (it encodes the whole name), so this test navigates directly
    const page = await newPage()
    const peerId = randomUUID()
    await page.addInitScript((id) => {
      crypto.randomUUID = () => id
    }, peerId)
    await page.goto('/room/garden/')
    await page.locator('#call:enabled').waitFor()

    // The final slash is link formatting, not part of the name
    assert.deepEqual(await controls(page), beforeJoining('garden'))

    const from = ready(server, 'server').output().length
    await page.click('#call')
    await ready(server, 'server').waitForOutput(
      `user: ${peerId} - joined: garden`,
      from
    )
    // The status settles after admission; poll instead of racing the render
    await eventually(() => controls(page), inCall('garden', '1st in the room'))
  })

  void test('the stream offered to a member carries one video and one audio track', async () => {
    // Capture stays blocked: a granted microphone would replace the tracks
    // the room constructed its offered stream with before the offer is read
    const a = await openRoom('stream-shape', [withoutCamera, recordRoomCalls])
    await join(a)
    const b = await openRoom('stream-shape')
    await join(b)

    // The member already in the room calls the joiner, offering one
    // photo-or-camera track and one silent-or-microphone track
    await eventually(
      () =>
        a.page.evaluate(() =>
          window.outgoingLocalStreams.map((stream) =>
            stream
              .getTracks()
              .map((track) => track.kind)
              .sort()
              .join('+')
          )
        ),
      ['audio+video']
    )
  })

  void test('a plain join with an empty early-call queue answers nothing, closes nothing and logs no console error', async () => {
    const room = await openRoom('quiet-join', recordRoomCalls)
    const consoleErrors: string[] = []
    room.page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text())
    })

    await join(room)
    await eventually(status(room.page), '1st in the room')

    // No one called, so nothing was decided, shown or logged
    assert.deepEqual(await room.page.evaluate(() => window.answeredCalls), [])
    assert.deepEqual(await room.page.evaluate(() => window.closedCalls), [])
    assert.equal((await controls(room.page)).error, null)
    assert.deepEqual(consoleErrors, [])
  })

  void test('everyone in the room sees and hears everyone else', async () => {
    const a = await openRoom('trio')
    const b = await openRoom('trio')
    const c = await openRoom('trio')
    const elsewhere = await openRoom('elsewhere')
    await join(elsewhere)
    await join(a)
    await join(b)
    await eventually(status(a.page), '2nd in the room')
    await eventually(status(b.page), '2nd in the room')
    await join(c)

    const two = ['audio+video playing', 'audio+video playing']
    for (const { page } of [a, b, c]) {
      await eventually(attendees(page), two)
      assert.deepEqual(await controls(page), inCall('trio', '3rd in the room'))
    }
    assert.deepEqual(await attendees(elsewhere.page)(), [])
    assert.equal(await status(elsewhere.page)(), '1st in the room')
  })

  void test('the fourth person in a room is told they are 4th', async () => {
    const pages = [
      await openRoom('quartet'),
      await openRoom('quartet'),
      await openRoom('quartet'),
      await openRoom('quartet')
    ]
    for (const [index, room] of pages.entries()) {
      await join(room)
      const wanted = ['1st', '2nd', '3rd', '4th'][index]
      await eventually(status(room.page), `${wanted} in the room`)
    }
  })

  void test('audio and video packets keep flowing both ways', async () => {
    const a = await openRoom('flow')
    const b = await openRoom('flow')
    await join(a)
    await join(b)
    await eventually(attendees(a.page), ['audio+video playing'])
    await eventually(attendees(b.page), ['audio+video playing'])

    const pages = [a.page, b.page]
    const before = await Promise.all(pages.map((page) => mediaFlow(page)()))
    await sleep(2000)
    const after = await Promise.all(pages.map((page) => mediaFlow(page)()))

    // Each side takes in, and sends out, more audio and video than it did
    // two seconds earlier, so media went both ways between the two readings
    for (const [i, flow] of after.entries()) {
      for (const key of [
        'audioReceived',
        'videoReceived',
        'framesDecoded',
        'audioSent',
        'videoSent'
      ] as const) {
        assert.ok(
          flow[key] > before[i][key],
          `page ${String(i + 1)}: ${key} did not increase from ${String(before[i][key])}`
        )
      }
    }
  })

  void test('a failed call connection logs the call error', async () => {
    const a = await openRoom('call-error')
    const b = await openRoom('call-error')
    await join(a)
    await join(b)
    await eventually(attendees(a.page), ['audio+video playing'])
    await eventually(attendees(b.page), ['audio+video playing'])

    // Watch for the error room.js logs from its call error handler
    const consoleErrors: {
      type?: string | undefined
      message?: string | undefined
    }[] = []
    a.page.on('console', (message) => {
      if (message.type() !== 'error') return
      const first = message.args()[0] as JSHandle | undefined
      first
        ?.evaluate((error) => ({
          type: (error as { type?: string } | null)?.type,
          message: (error as { message?: string } | null)?.message
        }))
        .then((entry) => consoleErrors.push(entry))
        .catch(() => {})
    })

    // Simulate the browser reporting the one live call's transport as
    // failed, so the page's own listener produces the error
    const driven = await a.page.evaluate(() => {
      const connections = window.recorded.peerConnections
      if (connections.length !== 1)
        return `expected one managed connection, found ${String(connections.length)}`
      const [pc] = connections
      if (typeof pc.oniceconnectionstatechange !== 'function')
        return 'the ICE listener is not registered'
      if (
        pc.iceConnectionState !== 'connected' &&
        pc.iceConnectionState !== 'completed'
      )
        return `connection not established: ${pc.iceConnectionState}`
      Object.defineProperty(pc, 'iceConnectionState', {
        configurable: true,
        get: () => 'failed'
      })
      pc.dispatchEvent(new Event('iceconnectionstatechange'))
      return 'ok'
    })
    assert.equal(driven, 'ok')

    // The call constructs the error without naming the peer's internal id
    const wanted = {
      type: 'negotiation-failed',
      message: 'Negotiation of the connection failed.'
    }
    await eventually(
      () =>
        Promise.resolve(
          consoleErrors.find(
            (entry) =>
              entry.type === wanted.type && entry.message === wanted.message
          ) ?? null
        ),
      wanted
    )

    // The call then closes itself, and the page drops the peer's video
    await eventually(attendees(a.page), [])
  })

  void test('Leave leaves the call for everyone, and Join joins again', async () => {
    const a = await openRoom('again')
    const b = await openRoom('again')
    await join(a)
    await join(b)
    await eventually(status(a.page), '2nd in the room')

    await b.page.click('#call')
    assert.deepEqual(await controls(b.page), beforeJoining('again'))
    assert.deepEqual(await attendees(b.page)(), [])
    await eventually(status(a.page), '1st in the room')
    assert.deepEqual(await attendees(a.page)(), [])

    await join(b)
    await eventually(status(a.page), '2nd in the room')
    await eventually(status(b.page), '2nd in the room')
  })

  void test('closing the page leaves the call', async () => {
    const a = await openRoom('closing', recordRoomCalls)
    const b = await openRoom('closing')
    await join(a)
    await join(b)
    await eventually(status(a.page), '2nd in the room')

    await b.page.context().close()
    // Approved semantics: a closed app is indistinguishable from a
    // temporary room loss, so the frozen tile lingers with the recovery
    // notice until the browser declares the call dead
    await eventually(
      async () => (await controls(a.page)).error,
      'Call connection: A call was interrupted. Waiting for its connection to recover.'
    )
    await eventually(status(a.page), '2nd in the room')
    // The browser declaring the call dead drives the call's
    // failed path, which emits negotiation-failed and closes; the app
    // ends the call visibly
    await a.page.evaluate(() => {
      const pc = window.outgoingConns[0].peerConnection
      Object.defineProperty(pc, 'iceConnectionState', { get: () => 'failed' })
      pc.dispatchEvent(new Event('iceconnectionstatechange'))
    })
    await eventually(
      async () => (await controls(a.page)).error,
      'Call connection: A call connection failed. The call ended. Error type: negotiation-failed. Detail: Negotiation of the connection failed.'
    )
    await eventually(status(a.page), '1st in the room')
    assert.deepEqual(await attendees(a.page)(), [])
  })

  void test('Turn On Camera and Turn Off Camera change what the call sends', async () => {
    const a = await openRoom('switch')
    const b = await openRoom('switch')
    await join(a)
    await join(b)
    await eventually(status(a.page), '2nd in the room')
    assert.deepEqual(await showsCamera(a.page), { self: false, sent: [false] })

    // Calls switch tracks without renegotiating, which takes a moment
    await a.page.click('#camera')
    await eventually(() => showsCamera(a.page), { self: true, sent: [true] })

    await a.page.click('#camera')
    await eventually(() => showsCamera(a.page), { self: false, sent: [false] })
  })

  void test('calls are turned down until you join', async () => {
    const room = await openRoom('quiet')
    const caller = await openCaller()
    await caller.join('quiet')

    // The server passes call messages only to members of the room, so a
    // page that has not joined never hears of the call
    const from = ready(server, 'server').output().length
    await caller.call(room.peerId)
    await ready(server, 'server').waitForOutput(
      'signal refused: not between room members',
      from
    )
    assert.equal(
      await room.page.evaluate(() => window.recorded.peerConnections.length),
      0
    )
    assert.deepEqual(await attendees(room.page)(), [])

    // Once the page joins, the caller's call is answered
    await join(room)
    await caller.call(room.peerId)
    await eventually(caller.answered, 1)
    await eventually(status(room.page), '2nd in the room')
  })

  void test('a new call from the same person replaces the old one', async () => {
    const room = await openRoom('twice')
    const caller = await openCaller()
    await caller.join('twice')
    await join(room)
    const connections = () =>
      room.page.evaluate(() =>
        window.recorded.peerConnections.map(
          (connection) => connection.signalingState === 'closed'
        )
      )

    await caller.call(room.peerId)
    await eventually(caller.answered, 1)
    await caller.call(room.peerId)
    await eventually(caller.answered, 2)

    // The first call is closed and only the second one is shown
    assert.deepEqual(await connections(), [true, false])
    await eventually(attendees(room.page), ['audio+video playing'])
    assert.equal(await status(room.page)(), '2nd in the room')
  })

  void test('a refused Join goes back to Join after trying again', async () => {
    const room = await openRoom('taken')
    // Someone already in the room holds the page's id
    const squatter = io(ready(server, 'server').url, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false
    })
    await new Promise<void>((resolve, reject) => {
      squatter.once('connect', () => {
        resolve()
      })
      squatter.once('connect_error', reject)
    })
    squatter.emit('join-room', 'taken', room.peerId)
    await ready(server, 'server').waitForOutput(
      `user: ${room.peerId} - joined: taken`
    )

    // The page keeps trying for a while, then shows Join again
    await room.page.click('#call')
    await eventually(
      () => controls(room.page),
      {
        ...beforeJoining('taken'),
        error:
          'Cannot join: The room still holds your earlier connection. It can take up to a minute to clear. Press Join to try again.'
      },
      20_000
    )
    // The microphone the failed join captured is stopped again
    await eventually(
      async () => (await audioStates(room.page)()).every((s) => s === 'ended'),
      true,
      3_000
    )
    // The page itself never got in: only the squatter's join is logged
    assert.equal(
      ready(server, 'server')
        .output()
        .match(new RegExp(`user: ${room.peerId} - joined: taken`, 'g'))?.length,
      1
    )
    squatter.disconnect()
  })

  void test('Leave cancels a Join that is still being retried', async (t) => {
    // The cancellation window is pinned to the real retry cadence, so
    // this test runs its own server without the suite's shortened
    // timings; teardown is registered the moment each resource exists
    const realTiming = await startServer({ PINTO_TEST_TIMINGS: '' })
    t.after(async () => {
      await realTiming.stop()
    })
    // The socket connects on construction, so its listeners are
    // registered immediately - attaching them later could miss the event
    // and hang - and the connection is awaited before anything else, so
    // an early connect_error is never an unhandled rejection
    const squatter = io(realTiming.url, {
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
    const room = await openRoom('taken-leave', undefined, realTiming)
    squatter.emit('join-room', 'taken-leave', room.peerId)
    await realTiming.waitForOutput(`user: ${room.peerId} - joined: taken-leave`)

    // Join is refused and retried every 2 seconds; Leave cancels that
    const from = realTiming.output().length
    await room.page.click('#call')
    await realTiming.waitForOutput(
      'join-room refused: id already in room',
      from
    )
    await room.page.click('#call') // Leave
    await sleep(4_500) // beyond the next retry
    assert.equal(
      realTiming
        .output()
        .slice(from)
        .match(/join-room refused: id already in room/g)?.length,
      1
    )
    assert.equal(
      realTiming
        .output()
        .match(new RegExp(`user: ${room.peerId} - joined: taken-leave`, 'g'))
        ?.length,
      1
    )
  })

  void test('a call that beats the roster answer waits for it, then is answered', async () => {
    const room = await openRoom('early-call', [heldJoinAnswer, recordRoomCalls])
    const caller = await openCaller()
    await caller.join('early-call')
    const callerId = await caller.page.evaluate(() => window.caller.id)
    // Call the moment the server says someone joined
    await caller.page.evaluate(() => {
      const callerSocket = window.caller.socket
      if (!callerSocket)
        throw new Error('caller socket missing before user-connected')
      callerSocket.on('user-connected', (peerId: string) => {
        window.caller.call(peerId)
      })
    })

    await room.page.click('#call') // Join; the page's roster answer is held

    // The offer arrives while the roster answer is held. An incoming call
    // has no connection until it is answered, so no connection and no
    // answer here; only the answer after release proves the call was
    // queued, not refused.
    await eventually(
      () =>
        room.page.evaluate((id) => window.incomingCalls.includes(id), callerId),
      true
    )
    assert.equal(
      await room.page.evaluate(() => window.recorded.peerConnections.length),
      0
    )
    assert.equal(await caller.answered(), 0)
    assert.deepEqual(await closedCalls(room.page), [])

    // The roster answer lands: the queued call is decided and answered
    await room.page.waitForFunction(() => window.heldJoinAnswers.length === 1)
    await room.page.evaluate(() => {
      window.releaseJoinAnswer()
    })
    await eventually(
      () => room.page.evaluate(() => window.recorded.peerConnections.length),
      1
    )
    await eventually(caller.answered, 1, 6_000)
  })

  void test('capture grants that arrive after Leave are stopped, not used', async () => {
    const room = await openRoom('gated-leave', gatedCapture)

    // Camera chosen before Join, so Join asks for the camera and microphone;
    // Leave lands before either grant does
    await room.page.click('#camera')
    await room.page.click('#call')
    await room.page.waitForFunction(() => window.captureGate.length >= 2)
    await room.page.click('#call') // Leave
    await room.page.evaluate(async () => {
      for (const request of window.captureGate.splice(0))
        request.resolve(await window.realGetUserMedia(request.constraints))
    })

    // The late grants are discarded: nothing they captured stays live
    await eventually(
      async () => (await allTrackStates(room.page)()).length,
      2,
      3_000
    )
    assert.deepEqual(await allTrackStates(room.page)(), ['ended', 'ended'])
    assert.deepEqual(await showsCamera(room.page), { self: false, sent: [] })
    assert.deepEqual(await controls(room.page), {
      ...beforeJoining('gated-leave'),
      camera: 'Turn Off Camera',
      photoInput: false,
      hint: ''
    })
  })

  void test('capture grants that arrive after a failed Join are stopped, not used', async () => {
    const room = await openRoom('gated-failed', gatedCapture)
    // Someone already in the room holds the page's id, so Join is refused
    const squatter = io(ready(server, 'server').url, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false
    })
    await new Promise<void>((resolve, reject) => {
      squatter.once('connect', () => {
        resolve()
      })
      squatter.once('connect_error', reject)
    })
    squatter.emit('join-room', 'gated-failed', room.peerId)
    await ready(server, 'server').waitForOutput(
      `user: ${room.peerId} - joined: gated-failed`
    )

    // Camera chosen before Join; the grants are still held when the join
    // fails after all retries and the page returns to Join
    await room.page.click('#camera')
    await room.page.click('#call')
    await room.page.waitForFunction(() => window.captureGate.length >= 2)
    await eventually(
      () => controls(room.page),
      {
        ...beforeJoining('gated-failed'),
        camera: 'Turn Off Camera',
        photoInput: false,
        hint: '',
        error:
          'Cannot join: The room still holds your earlier connection. It can take up to a minute to clear. Press Join to try again.'
      },
      20_000
    )
    await room.page.evaluate(async () => {
      for (const request of window.captureGate.splice(0))
        request.resolve(await window.realGetUserMedia(request.constraints))
    })

    // The retired grants are discarded: nothing they captured stays live
    await eventually(
      async () => (await allTrackStates(room.page)()).length,
      2,
      3_000
    )
    assert.deepEqual(await allTrackStates(room.page)(), ['ended', 'ended'])
    squatter.disconnect()
  })

  for (const kind of ['video', 'audio'] as const) {
    for (const newerJoin of [false, true]) {
      const boundary = newerJoin ? 'a newer Join' : 'Leave'
      void test(`${kind} rejection after ${boundary} is ignored`, async () => {
        const name = `old-rejection-${kind}-${String(newerJoin)}`
        const room = await openRoom(name, gatedCapture)
        if (kind === 'video') await room.page.click('#camera')
        await join(room)
        await room.page.waitForFunction(() => window.captureGate.length > 0)
        await room.page.click('#call') // Leave retires the first requests
        if (newerJoin) {
          await join(room)
          await room.page.waitForFunction(
            (count) => window.captureGate.length >= count,
            kind === 'video' ? 4 : 2
          )
        }
        await room.page.evaluate(async (kind) => {
          const count = kind === 'video' ? 2 : 1
          const requests = window.captureGate.splice(0)
          for (const request of requests.slice(count))
            request.resolve(await window.realGetUserMedia(request.constraints))
          for (const request of requests.slice(0, count)) {
            if (request.constraints?.[kind])
              request.reject(new DOMException('Old denial', 'NotAllowedError'))
            else
              request.resolve(
                await window.realGetUserMedia(request.constraints)
              )
          }
          // Allow async capture continuations to handle the old result.
          await new Promise((resolve) => setTimeout(resolve, 0))
        }, kind)
        const expected = newerJoin
          ? inCall(name, '1st in the room')
          : beforeJoining(name)
        assert.deepEqual(await controls(room.page), {
          ...expected,
          ...(kind === 'video'
            ? { camera: 'Turn Off Camera', photoInput: false, hint: '' }
            : {})
        })
        if (newerJoin) {
          await eventually(
            async () =>
              (await allTrackStates(room.page)()).filter(
                (state) => state === 'live'
              ).length,
            kind === 'video' ? 2 : 1,
            3_000
          )
          await room.page.click('#call')
        }
        await eventually(
          async () =>
            (await allTrackStates(room.page)()).every(
              (state) => state === 'ended'
            ),
          true,
          3_000
        )
      })
    }
  }

  for (const kind of ['video', 'audio'] as const) {
    void test(`${kind} rapid toggles retire older capture in both orders`, async () => {
      for (const latestFirst of [false, true]) {
        const room = await openRoom(
          `toggle-${kind}-${String(latestFirst)}`,
          gatedCapture
        )
        const button = kind === 'video' ? '#camera' : '#mute'
        if (kind === 'video') await room.page.click(button)
        else await room.page.click(button) // Join muted, with no pending mic
        await join(room)
        if (kind === 'video') {
          await room.page.waitForFunction(() => window.captureGate.length === 2)
          // Finish the unrelated microphone request first.
          await room.page.evaluate(async () => {
            const index = window.captureGate.findIndex(
              (r) => r.constraints?.audio
            )
            const [request] = window.captureGate.splice(index, 1)
            request.resolve(await window.realGetUserMedia(request.constraints))
          })
        } else await room.page.click(button) // First pending mic request
        await room.page.waitForFunction(() => window.captureGate.length === 1)
        await room.page.click(button) // Off while first request is pending
        await room.page.click(button) // On creates the current request
        await room.page.waitForFunction(() => window.captureGate.length === 2)
        const states = await room.page.evaluate(async (latestFirst) => {
          const requests = window.captureGate.splice(0)
          const streams: MediaStream[] = []
          for (const index of latestFirst ? [1, 0] : [0, 1]) {
            streams[index] = await window.realGetUserMedia(
              requests[index].constraints
            )
            requests[index].resolve(streams[index])
            await new Promise((resolve) => setTimeout(resolve, 0))
          }
          return streams.map((stream) => stream.getTracks()[0].readyState)
        }, latestFirst)
        assert.deepEqual(states, ['ended', 'live'])
        await room.page.click(button) // Stop Video or Mute
        await eventually(
          async () =>
            room.page.evaluate(
              (kind) =>
                window.recorded.mediaStreams
                  .flatMap((stream) => stream.getTracks())
                  .filter((track) => track.kind === kind)
                  .every((track) => track.readyState === 'ended'),
              kind
            ),
          true,
          3_000
        )
        await room.page.click('#call') // Leave stops any other capture too
        await eventually(
          async () =>
            (await allTrackStates(room.page)()).every(
              (state) => state === 'ended'
            ),
          true,
          3_000
        )
      }
    })
  }

  for (const kind of ['video', 'audio'] as const) {
    void test(`${kind} grant that arrives after the choice changed is stopped, not used`, async () => {
      const name = `choice-changed-${kind}`
      const room = await openRoom(name, gatedCapture)
      const button = kind === 'video' ? '#camera' : '#mute'
      if (kind === 'video') await room.page.click(button)
      await join(room)
      await room.page.waitForFunction(() => window.captureGate.length > 0)
      if (kind === 'video') {
        // Finish the unrelated microphone request first
        await room.page.evaluate(async () => {
          const index = window.captureGate.findIndex(
            (request) => request.constraints?.audio
          )
          const [request] = window.captureGate.splice(index, 1)
          request.resolve(await window.realGetUserMedia(request.constraints))
        })
        await room.page.waitForFunction(() => window.captureGate.length === 1)
      }

      // The choice changes while the capture grant is still pending
      await room.page.click(button)
      await room.page.evaluate(async () => {
        const [request] = window.captureGate.splice(0)
        request.resolve(await window.realGetUserMedia(request.constraints))
      })

      // The late grant is stopped, never shown or sent
      await eventually(
        async () =>
          room.page.evaluate(
            (kind) =>
              window.recorded.mediaStreams
                .flatMap((stream) => stream.getTracks())
                .filter((track) => track.kind === kind)
                .map((track) => track.readyState),
            kind
          ),
        ['ended'],
        3_000
      )
      assert.deepEqual(await controls(room.page), {
        ...inCall(name, '1st in the room'),
        ...(kind === 'audio' ? { mute: 'Unmute' } : {})
      })
      if (kind === 'video')
        assert.deepEqual(await showsCamera(room.page), {
          self: false,
          sent: []
        })
    })
  }

  for (const kind of ['video', 'audio'] as const) {
    void test(`${kind} rejection from before a newer choice is ignored`, async () => {
      const name = `choice-race-${kind}`
      const room = await openRoom(name, gatedCapture)
      const button = kind === 'video' ? '#camera' : '#mute'
      if (kind === 'video') await room.page.click(button)
      await join(room)
      await room.page.waitForFunction(() => window.captureGate.length > 0)
      if (kind === 'video') {
        // Finish the unrelated microphone request first
        await room.page.evaluate(async () => {
          const index = window.captureGate.findIndex(
            (request) => request.constraints?.audio
          )
          const [request] = window.captureGate.splice(index, 1)
          request.resolve(await window.realGetUserMedia(request.constraints))
        })
        await room.page.waitForFunction(() => window.captureGate.length === 1)
      }

      // Off retires the pending request; on starts the current one
      await room.page.click(button)
      await room.page.click(button)
      await room.page.waitForFunction(() => window.captureGate.length === 2)
      await room.page.evaluate(async () => {
        const [older, newer] = window.captureGate.splice(0)
        older.reject(new DOMException('Old denial', 'NotAllowedError'))
        // Let the retired rejection's continuation run first
        await new Promise((resolve) => setTimeout(resolve, 0))
        newer.resolve(await window.realGetUserMedia(newer.constraints))
      })

      // The retired rejection writes no choice and shows no error; the
      // current grant is live and used
      assert.deepEqual(await controls(room.page), {
        ...inCall(name, '1st in the room'),
        ...(kind === 'video'
          ? { camera: 'Turn Off Camera', photoInput: false, hint: '' }
          : {})
      })
      await eventually(
        async () =>
          room.page.evaluate(
            (kind) =>
              window.recorded.mediaStreams
                .flatMap((stream) => stream.getTracks())
                .filter((track) => track.kind === kind)
                .map((track) => track.readyState),
            kind
          ),
        ['live'],
        3_000
      )
      if (kind === 'video')
        await eventually(() => showsCamera(room.page), {
          self: true,
          sent: []
        })
    })
  }
})

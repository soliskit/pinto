// Call failure checks: media update failures, call loss, remote departure and pending-call timeout.
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { eventually } from './helpers.ts'
import {
  type Room,
  controls,
  heldJoinAnswer,
  join,
  neverAnswerCalls,
  openRoom,
  ready,
  recordCallTimeline,
  recordRoomCalls,
  server,
  status
} from './room-fixtures.ts'

for (const kind of ['video', 'audio']) {
  void test(`a failed ${kind} update ends only that call and shows the failure`, async () => {
    const a = await openRoom('failed-media-update', recordRoomCalls)
    const b = await openRoom('failed-media-update')
    const c = await openRoom('failed-media-update')
    await join(a)
    await join(b)
    await join(c)
    await eventually(status(a.page), '3rd in the room')
    if (kind === 'audio') await a.page.click('#mute')
    await a.page.evaluate(
      ({ peerId, kind }) => {
        const call = window.outgoingConns.find((each) => each.peer === peerId)
        assertCall(call)
        const sender = call.peerConnection
          .getSenders()
          .find((each) => each.track?.kind === kind)
        if (!sender) throw Error('missing video sender')
        sender.replaceTrack = () =>
          Promise.reject(Error('injected replacement failure'))
        function assertCall(value: unknown): asserts value is TestCall {
          if (!value) throw Error('missing outgoing call')
        }
      },
      { peerId: b.peerId, kind }
    )
    await a.page.click(kind === 'video' ? '#camera' : '#mute')
    await eventually(
      async () => (await controls(a.page)).error,
      'Call connection: A media update failed. This call ended: injected replacement failure'
    )
    await eventually(status(a.page), '2nd in the room')
    await eventually(
      () =>
        a.page.evaluate(
          (id) => window.outgoingConns.find((each) => each.peer === id)?.open,
          c.peerId
        ),
      true
    )
  })
}

void test('call loss warns, recovery clears only that warning, and Leave is quiet', async () => {
  const a = await openRoom('call-loss-warning', recordRoomCalls)
  const b = await openRoom('call-loss-warning')
  await join(a)
  await join(b)
  await eventually(status(a.page), '2nd in the room')
  await a.page.evaluate(() => {
    window.outgoingConns[0].emit('iceStateChanged', 'disconnected')
  })
  await eventually(
    async () => (await controls(a.page)).error,
    'Call connection: A call was interrupted. Waiting for its connection to recover.'
  )
  await a.page.evaluate(() => {
    window.outgoingConns[0].emit('iceStateChanged', 'connected')
  })
  await eventually(async () => (await controls(a.page)).error, null)
  await a.page.click('#call')
  assert.equal((await controls(a.page)).error, null)
  assert.equal((await controls(b.page)).error, null)
})

void test('a terminal call failure is shown and the call removed', async () => {
  const a = await openRoom('call-terminal-warning', recordRoomCalls)
  const b = await openRoom('call-terminal-warning')
  await join(a)
  await join(b)
  await eventually(status(a.page), '2nd in the room')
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
})

for (const [message, expected] of [
  ['', 'No further error details are available.'],
  ['   ', 'No further error details are available.'],
  ['injected detail', 'Detail: injected detail']
] as const) {
  void test(`a call error with message "${message}" shows its type and ${expected}`, async () => {
    const a = await openRoom('call-error-detail', recordRoomCalls)
    const b = await openRoom('call-error-detail')
    await join(a)
    await join(b)
    await eventually(status(a.page), '2nd in the room')
    await a.page.evaluate((message) => {
      window.outgoingConns[0].emit('error', {
        type: 'negotiation-failed',
        message
      })
    }, message)
    await eventually(
      async () => (await controls(a.page)).error,
      `Call connection: A call connection failed. The call ended. Error type: negotiation-failed. ${expected}`
    )
    await eventually(status(a.page), '1st in the room')
  })
}

/** Failure-only evidence; never change an assertion or wait for capture. */
async function withCallFailureDiagnostics(
  run: (rooms: Room[]) => Promise<void>
) {
  const rooms: Room[] = []
  try {
    await run(rooms)
  } catch (error) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // Log the original failure before any fallible browser read. This helper
      // server clears KEY and Twilio credentials; never log raw pairing payloads.
      console.error('Call-state assertion', String(error).slice(0, 4000))
      console.error(
        'Call-state server',
        JSON.stringify(
          ready(server, 'server')
            .output()
            .split('\n')
            .filter((line) => rooms.some((room) => line.includes(room.peerId)))
            .slice(-30)
        )
      )
      await Promise.race([
        Promise.allSettled(
          rooms.flatMap((room) => [
            controls(room.page).then((value) => {
              console.error(
                'Call-state controls',
                room.peerId,
                JSON.stringify(value)
              )
              return null
            }),
            room.page
              .evaluate(() => ({
                calls: ((window as Partial<Window>).outgoingConns ?? [])
                  .slice(-10)
                  .map((call) => {
                    const connection =
                      call.peerConnection as RTCPeerConnection | null
                    return {
                      peer: call.peer,
                      connectionId: call.connectionId,
                      open: call.open,
                      connectionState: connection?.connectionState ?? null,
                      iceConnectionState: connection?.iceConnectionState ?? null
                    }
                  })
              }))
              .then((value) => {
                console.error(
                  'Call-state connections',
                  room.peerId,
                  JSON.stringify(value)
                )
                return null
              })
          ])
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(Error('diagnostic capture timed out'))
          }, 2000)
        })
      ])
    } catch {
      // Capture is best-effort; only the original failure decides the test.
    } finally {
      clearTimeout(timer)
    }
    throw error
  }
}

void test('a late failed media update cannot end a replacement call', async () => {
  await withCallFailureDiagnostics(async (rooms) => {
    const a = await openRoom('late-media-failure', recordRoomCalls)
    rooms.push(a)
    const b = await openRoom('late-media-failure')
    rooms.push(b)
    await join(a)
    await join(b)
    await eventually(status(a.page), '2nd in the room')
    const rejectUpdate = await a.page.evaluateHandle(() => {
      const sender = window.outgoingConns[0].peerConnection
        .getSenders()
        .find((each) => each.track?.kind === 'video')
      if (!sender) throw Error('missing video sender')
      let rejectUpdate: ((error: Error) => void) | null = null
      sender.replaceTrack = () =>
        new Promise((_resolve, reject) => {
          rejectUpdate = reject
        })
      const requested = async () => {
        // The camera replacement is requested after the capture is granted,
        // and coverage instrumentation slows that path
        const deadline = Date.now() + 10_000
        while (rejectUpdate === null) {
          if (Date.now() > deadline) {
            throw Error('replacement was never requested')
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      }
      return {
        requested,
        reject: () => {
          rejectUpdate?.(Error('late old failure'))
        }
      }
    })
    await a.page.click('#camera')
    // Leave only after the replacement is pending, or Leave retires the
    // capture before it ever asks for one
    await rejectUpdate.evaluate((update) => update.requested())
    await a.page.click('#call')
    await eventually(status(b.page), '1st in the room')
    // B initiates the replacement call after A rejoins.
    await join(a)
    await eventually(status(a.page), '2nd in the room')
    await rejectUpdate.evaluate((update) => {
      update.reject()
    })
    assert.equal((await controls(a.page)).error, null)
    assert.equal(await status(a.page)(), '2nd in the room')
    await rejectUpdate.dispose()
  })
})

void test('losing a remote room transport warns and preserves an unrelated call', async () => {
  await withCallFailureDiagnostics(async (rooms) => {
    // Phase markers and streamed record lines keep evidence even when an
    // outside kill ends the run; lines still in flight at the kill are lost
    const phase = (name: string) => {
      console.log(`C8a phase: ${name}`)
    }
    phase('setup: open a')
    const a = await openRoom('remote-room-loss', [recordCallTimeline])
    rooms.push(a)
    // Stream the observed page's record lines and page errors as they
    // happen; filtered to the recorder's own prefix, this page only
    a.page.on('console', (message) => {
      const text = message.text()
      if (text.startsWith('Call-timeline-')) console.log(text)
    })
    a.page.on('pageerror', (error) => {
      console.log(`C8a pageerror: ${String(error)}`)
    })
    phase('setup: open b')
    const b = await openRoom('remote-room-loss')
    rooms.push(b)
    phase('setup: open c')
    const c = await openRoom('remote-room-loss')
    rooms.push(c)
    phase('setup: joins')
    await join(a)
    await join(b)
    await join(c)
    await eventually(status(a.page), '3rd in the room')
    const timeline = () =>
      a.page.evaluate(
        () =>
          (
            window as unknown as {
              callTimeline: {
                event: string
                conn?: string
                errorAfter?: string | null
                statusAfter?: string | null
              }[]
            }
          ).callTimeline
      )
    const bConnectionId = () =>
      a.page.evaluate(
        (id) =>
          window.outgoingConns.find((each) => each.peer === id)?.connectionId,
        b.peerId
      )
    phase('offline: emulate')
    const cdp = await b.page.context().newCDPSession(b.page)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0
    })
    phase('offline: emulated')
    // Drop b's room socket at the transport, as a lost network does
    await b.page.evaluate(async () => {
      const pairing = '/room-pairing.js'
      const { socket } = (await import(pairing)) as {
        socket: { io: { engine: { close: () => void } } }
      }
      socket.io.engine.close()
    })
    // b's call was placed when b joined: its connectionId is already fixed
    phase('id: lost member connection')
    const lostId = await bConnectionId()
    // The record is evidence on either outcome and the page is destroyed
    // at cleanup: dump it through the console channel the diagnostics use.
    // Instrumentation never decides the outcome: a dump failure is logged,
    // not thrown
    const dump = async () => {
      try {
        const entries = await timeline()
        console.log(`Call-timeline ${JSON.stringify(entries)}`)
      } catch (dumpError) {
        console.log(`Call-timeline dump failed: ${String(dumpError)}`)
      }
    }
    type TimelineEntry = Awaited<ReturnType<typeof timeline>>[number]
    const isWaitingRecovery = (entry: TimelineEntry) =>
      entry.errorAfter?.includes('Waiting for its connection to recover') ===
        true && entry.statusAfter === '3rd in the room'
    const isTerminalLoss = (entry: TimelineEntry) =>
      entry.conn !== undefined &&
      entry.conn === lostId &&
      entry.errorAfter?.includes('A call connection failed. The call ended.')
    const isRoomLoss = (entry: TimelineEntry) =>
      entry.event === 'user-disconnected' &&
      entry.errorAfter?.includes("other person's room connection was lost")
    // REQ 21 designs both orders for a remote transport loss: the departure
    // notice can arrive while the call is still live (the waiting notice,
    // then the terminal call-failure notice), or the call can close before
    // its departure notice (the room-connection-lost notice). Either order
    // is correct, so the record decides which one happened and each order
    // is checked against its own designed warning
    let expectedError: string
    try {
      phase('wait: declared loss')
      // Wait for whichever terminal evidence the actual order produces:
      // the terminal close notice on the lost connection, or the room-loss
      // notice on the departure announcement (single test-only 90s bound,
      // not an app deadline)
      await eventually(
        async () => {
          const entries = await timeline()
          return entries.some(isTerminalLoss) || entries.some(isRoomLoss)
        },
        true,
        90_000
      )
      phase('record: ordered assertions')
      const entries = await timeline()
      const waitingAt = entries.findIndex(isWaitingRecovery)
      const terminalAt = entries.findIndex(isTerminalLoss)
      const roomLossAt = entries.findIndex(isRoomLoss)
      const closeAt = entries.findIndex(
        (entry) => entry.event === 'close' && entry.conn === lostId
      )
      if (terminalAt >= 0) {
        // Linger order: the waiting notice precedes the terminal one
        assert.ok(waitingAt >= 0 && waitingAt < terminalAt)
        expectedError =
          'Call connection: A call connection failed. The call ended. Error type: negotiation-failed. Detail: Negotiation of the connection failed.'
      } else {
        // Close-first order: the close precedes the announcement, and the
        // room-loss notice is its designed terminal evidence
        assert.ok(roomLossAt >= 0 && closeAt >= 0 && closeAt < roomLossAt)
        expectedError =
          "Call connection: A call ended because the other person's room connection was lost. No automatic redial is attempted."
      }
    } catch (error) {
      // Evidence first, then the original failure
      await dump()
      throw error
    }
    phase('evidence: dump')
    await dump()
    phase('live: terminal state')
    // The live page shows the terminal state for the order that happened
    assert.ok(expectedError)
    assert.equal((await controls(a.page)).error, expectedError)
    await eventually(status(a.page), '2nd in the room')
    await eventually(
      () =>
        a.page.evaluate(
          (id) => window.outgoingConns.find((each) => each.peer === id)?.open,
          c.peerId
        ),
      true
    )
  })
})

for (const reason of [
  undefined,
  'unknown',
  'client namespace disconnect',
  'ping timeout',
  'transport close',
  'transport error'
]) {
  void test(`room loss after call close with ${String(reason)} keeps the warning policy`, async () => {
    const a = await openRoom('closed-call-loss', [
      heldJoinAnswer,
      recordRoomCalls
    ])
    const b = await openRoom('closed-call-loss')
    const c = await openRoom('closed-call-loss')
    await join(a)
    await a.page.evaluate(() => {
      window.releaseJoinAnswer()
    })
    await join(b)
    await join(c)
    await eventually(status(a.page), '3rd in the room')
    await a.page.evaluate((id) => {
      window.outgoingConns.find((call) => call.peer === id)?.close()
    }, b.peerId)
    await eventually(status(a.page), '2nd in the room')
    await a.page.evaluate(
      ({ peerId, reason }) => {
        for (const listener of window.roomSocket.listeners('user-disconnected'))
          listener(peerId, reason)
      },
      { peerId: b.peerId, reason }
    )
    const failure =
      reason === 'ping timeout' ||
      reason === 'transport close' ||
      reason === 'transport error'
    await eventually(
      async () => (await controls(a.page)).error,
      failure
        ? "Call connection: A call ended because the other person's room connection was lost. No automatic redial is attempted."
        : null
    )
    await eventually(
      () =>
        a.page.evaluate(
          (id) => window.outgoingConns.find((call) => call.peer === id)?.open,
          c.peerId
        ),
      true
    )
    // A duplicate announcement cannot create another warning after consumption.
    if (!failure) {
      await a.page.evaluate((id) => {
        for (const listener of window.roomSocket.listeners('user-disconnected'))
          listener(id, 'ping timeout')
      }, b.peerId)
      assert.equal((await controls(a.page)).error, null)
    }
  })
}

void test('local Leave retires a closed call before a later room-loss notice', async () => {
  const a = await openRoom('closed-call-leave', [
    heldJoinAnswer,
    recordRoomCalls
  ])
  const b = await openRoom('closed-call-leave')
  await join(a)
  await a.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  await join(b)
  await eventually(status(a.page), '2nd in the room')
  await a.page.evaluate(() => {
    window.outgoingConns[0].close()
  })
  await eventually(status(a.page), '1st in the room')
  await a.page.click('#call')
  await a.page.evaluate((id) => {
    for (const listener of window.roomSocket.listeners('user-disconnected'))
      listener(id, 'ping timeout')
  }, b.peerId)
  assert.equal((await controls(a.page)).error, null)
})

for (const leave of ['local', 'remote']) {
  void test(`retiring an interrupted call on ${leave} Leave clears only its waiting warning`, async () => {
    const a = await openRoom('interrupted-retirement', recordRoomCalls)
    const b = await openRoom('interrupted-retirement')
    await join(a)
    await join(b)
    await eventually(status(a.page), '2nd in the room')
    await a.page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () =>
        Promise.reject(Error('unrelated camera failure'))
    })
    await a.page.click('#camera')
    await eventually(
      async () => (await controls(a.page)).error,
      "Camera and microphone: Pinto can't reach your camera or microphone: unrelated camera failure"
    )
    await a.page.evaluate(() => {
      window.outgoingConns[0].emit('iceStateChanged', 'disconnected')
    })
    await a.page.waitForFunction(() =>
      document
        .querySelector('#error')
        ?.textContent.includes('Waiting for its connection')
    )
    await (leave === 'local' ? a : b).page.click('#call')
    await eventually(
      async () => (await controls(a.page)).error,
      "Camera and microphone: Pinto can't reach your camera or microphone: unrelated camera failure"
    )
    const rejoining = leave === 'local' ? a : b
    await join(rejoining)
    await eventually(status(a.page), '2nd in the room')
    await a.page.evaluate(() => {
      window.outgoingConns[0].emit('iceStateChanged', 'connected')
    })
    assert.equal(
      (await controls(a.page)).error,
      "Camera and microphone: Pinto can't reach your camera or microphone: unrelated camera failure"
    )
  })
}

for (const reason of [
  undefined,
  'unrecognized reason',
  'ping timeout',
  'transport close',
  'transport error'
]) {
  void test(`remote departure with ${String(reason)} has a bounded warning policy`, async () => {
    const a = await openRoom('departure-policy', [
      heldJoinAnswer,
      recordRoomCalls
    ])
    const b = await openRoom('departure-policy')
    await join(a)
    await a.page.evaluate(() => {
      window.releaseJoinAnswer()
    })
    await join(b)
    await eventually(status(a.page), '2nd in the room')
    // Established before the loss: media has flowed, the pending timer retired
    await eventually(
      () =>
        a.page.evaluate(
          (id) => window.outgoingStreams.some((each) => each.peer === id),
          b.peerId
        ),
      true
    )
    await a.page.evaluate(
      ({ peerId, reason }) => {
        for (const listener of window.roomSocket.listeners('user-disconnected'))
          listener(peerId, reason)
      },
      { peerId: b.peerId, reason }
    )
    const transportLoss =
      reason === 'ping timeout' ||
      reason === 'transport close' ||
      reason === 'transport error'
    await eventually(
      async () => (await controls(a.page)).error,
      transportLoss
        ? 'Call connection: A call was interrupted. Waiting for its connection to recover.'
        : null
    )
    // A kept call keeps its frozen tile; any other departure removes it
    await eventually(
      status(a.page),
      transportLoss ? '2nd in the room' : '1st in the room'
    )
    // Temporary transport loss keeps the call; any other departure ends it
    await eventually(
      () =>
        a.page.evaluate(
          (id) => window.outgoingConns.find((conn) => conn.peer === id)?.open,
          b.peerId
        ),
      transportLoss
    )
  })
}

/**
 * Joins two members, loses the transport of b's call on a's page, announces b
 * again with the given epoch and returns the open state of every call a placed
 * to b after the announcement; b's own call to a is not among them.
 * @param {string} name
 * @param {boolean} bFirst whether b joins before a, so a learns b's epoch from the roster
 * @param {number} epoch
 */
async function keptCallThenAnnounced(
  name: string,
  bFirst: boolean,
  epoch: number
) {
  const a = await openRoom(name, [heldJoinAnswer, recordRoomCalls])
  const b = await openRoom(name)
  if (bFirst) await join(b)
  await join(a)
  await a.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  if (!bFirst) await join(b)
  await eventually(status(a.page), '2nd in the room')
  // Media flows over a's own call; when b was first, a answers b's call
  await eventually(
    () =>
      a.page.evaluate(
        (id) =>
          window.outgoingStreams.some((each) => each.peer === id) ||
          window.answeredCalls.includes(id),
        b.peerId
      ),
    true
  )
  await a.page.evaluate((id) => {
    for (const listener of window.roomSocket.listeners('user-disconnected'))
      listener(id, 'ping timeout')
  }, b.peerId)
  // A kept call keeps its frozen tile: membership display is unchanged
  await eventually(status(a.page), '2nd in the room')
  await eventually(
    async () => (await controls(a.page)).error,
    'Call connection: A call was interrupted. Waiting for its connection to recover.'
  )
  await a.page.evaluate(
    ({ id, announced }) => {
      for (const listener of window.roomSocket.listeners('user-connected'))
        listener(id, announced)
    },
    { id: b.peerId, announced: epoch }
  )
  await eventually(status(a.page), '2nd in the room')
  await eventually(async () => (await controls(a.page)).error, null)
  return a.page.evaluate(
    (id) =>
      window.outgoingConns
        .filter((conn) => conn.peer === id)
        .map((conn) => conn.open),
    b.peerId
  )
}

void test('a call kept through transport loss retires when the member rejoins in a new session, and a fresh call is placed', async () => {
  // The member rejoins with the next join epoch: its page closed every
  // call when its room connection dropped, so the kept call is one-sided.
  // It retires without a failure notice and a fresh call is placed.
  assert.deepEqual(await keptCallThenAnnounced('loss-new-session', false, 2), [
    false,
    true
  ])
})

void test('a call kept through transport loss survives the same session announced again', async () => {
  // The epoch came from the member's own join announcement
  assert.deepEqual(await keptCallThenAnnounced('loss-same-session', false, 1), [
    true
  ])
})

void test('a call kept through transport loss survives the same session when the roster named it', async () => {
  // The epoch came from the roster answer, and the kept call is b's own, so
  // a places no call to b
  assert.deepEqual(
    await keptCallThenAnnounced('loss-roster-session', true, 1),
    []
  )
})

void test('a call that never establishes ends visibly with exactly one fresh attempt', async () => {
  const a = await openRoom('pending-timeout', [recordRoomCalls])
  const b = await openRoom('pending-timeout', [neverAnswerCalls])
  await join(a)
  await join(b)
  // No media ever flows, so the roster status is not the signal here: the
  // placed call itself is
  await eventually(
    () =>
      a.page.evaluate(
        (id) => window.outgoingConns.filter((conn) => conn.peer === id).length,
        b.peerId
      ),
    1
  )
  // The stuck attempt ends visibly, then exactly one fresh attempt is placed
  await eventually(
    async () => (await controls(a.page)).error,
    'Call connection: A call could not be established in time. Trying once more.'
  )
  await eventually(
    () =>
      a.page.evaluate(
        (id) => window.outgoingConns.filter((conn) => conn.peer === id).length,
        b.peerId
      ),
    2
  )
  // The fresh attempt times out as well: visible end, and no third attempt
  await eventually(
    async () => (await controls(a.page)).error,
    'Call connection: A call could not be established in time. The call ended.'
  )
  await sleep(2_500)
  assert.equal(
    await a.page.evaluate(
      (id) => window.outgoingConns.filter((conn) => conn.peer === id).length,
      b.peerId
    ),
    2
  )
  assert.equal(
    await a.page.evaluate(
      (id) =>
        window.outgoingConns.some((conn) => conn.peer === id && conn.open),
      b.peerId
    ),
    false
  )
})

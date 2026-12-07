// Room admission checks: reconnects, buffered Joins, outside callers, Web Locks and transport exhaustion.
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { eventually, record } from './helpers.ts'
import {
  type Room,
  answeredCalls,
  beforeJoining,
  browser,
  closedCalls,
  contexts,
  controls,
  heldAnswers,
  heldJoinAnswer,
  incomingCalls,
  join,
  newPage,
  openCaller,
  openRoom,
  ready,
  recordRoomCalls,
  server,
  status
} from './room-fixtures.ts'

void test('after losing the PeerJS server, says so and reconnects with the same id', async () => {
  const a = await openRoom('reconnect')
  await a.page.evaluate(() => {
    window.recorded.peerSockets[0].close()
  })
  await eventually(
    async () => (await controls(a.page)).error,
    'Connection problem: network: Lost connection to server.'
  )

  // room.js waits out its reconnect delay before reconnecting
  const sockets = () =>
    a.page.evaluate(() =>
      window.recorded.peerSockets.map((socket) => {
        const id = new URL(socket.url).searchParams.get('id')
        return `${String(id)} ${socket.readyState === WebSocket.OPEN ? 'open' : 'closed'}`
      })
    )
  await eventually(sockets, [`${a.peerId} closed`, `${a.peerId} open`], 8_000)

  // And calls work again
  const b = await openRoom('reconnect')
  await join(a)
  await join(b)
  await eventually(status(a.page), '2nd in the room')
  await eventually(status(b.page), '2nd in the room')
  await eventually(async () => (await controls(a.page)).error, null)
})

void test('a rerender during a pairing outage keeps Leave enabled', async () => {
  const room = await openRoom('leave-in-outage')
  await join(room)
  await room.page.evaluate(() => {
    window.recorded.peerSockets[0].close()
  })
  await eventually(
    async () => (await controls(room.page)).error,
    'Connection problem: network: Lost connection to server.'
  )

  // Mute re-renders; leaving does not require an open pairing
  // connection, so the outage must not disable Leave
  await room.page.click('#mute')
  assert.equal((await controls(room.page)).call, 'Leave')
})

void test('a roster answer that arrives after Leave is ignored', async () => {
  const room = await openRoom('stale-roster', [heldJoinAnswer, recordRoomCalls])
  await room.page.click('#call') // First Join; its empty roster answer is held
  await room.page.waitForFunction(() => window.heldJoinAnswers.length === 1)
  await room.page.click('#call') // Leave retires that attempt

  // A member joins, then the page's fresh Join is answered with them in it
  const member = await openCaller()
  await member.join('stale-roster')
  await room.page.click('#call')
  await room.page.waitForFunction(() => window.heldJoinAnswers.length === 2)

  // The sensitivity below assumes the stale answer is a success with an
  // empty roster and the fresh one names the member; check both payloads
  assert.deepEqual(await heldAnswers(room.page), [
    [null, []],
    [null, [await member.page.evaluate(() => window.caller.peer.id)]]
  ])

  // The stale empty answer lands first. If it loaded a roster, the member
  // would be refused as a non-member below (line 341 prevents exactly that)
  await room.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  const memberId = await member.page.evaluate(() => window.caller.peer.id)
  await member.call(room.peerId)
  // Sending the offer does not wait for the room page to process it; hold
  // the fresh answer until the call has arrived and queued behind it,
  // or the drain below is not what answers the call
  await eventually(
    () => incomingCalls(room.page).then((ids) => ids.includes(memberId)),
    true
  )
  // Still waiting: neither answered nor closed, with one answer held.
  // With 341 deleted the member is already closed here, so the test fails
  // fast with a reason instead of timing out below.
  assert.ok(!(await closedCalls(room.page)).includes(memberId))
  assert.ok(!(await answeredCalls(room.page)).includes(memberId))
  assert.equal(await room.page.evaluate(() => window.heldJoinAnswers.length), 1)

  // The fresh answer names the member, so their waiting call is answered
  await room.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  await eventually(member.answered, 1)
  assert.ok(!(await closedCalls(room.page)).includes(memberId))
  assert.deepEqual(await answeredCalls(room.page), [memberId])
  await eventually(status(room.page), '2nd in the room')
})

void test('a call from outside the room is turned down while joined', async () => {
  const room = await openRoom('outsider', [heldJoinAnswer, recordRoomCalls])
  await join(room)
  // join() only waits for the server log; wait for the answer itself
  await room.page.waitForFunction(() => window.heldJoinAnswers.length === 1)
  assert.deepEqual(await heldAnswers(room.page), [[null, []]])
  await room.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  await eventually(status(room.page), '1st in the room')

  // The roster is loaded and empty: an outsider's offer is refused at once.
  // The positive proof is the spy seeing the room close the outsider's
  // incoming call (answerIfMember's refusal); the negative proof is that no
  // stream is ever sent back (a caller-side close event cannot be the proof:
  // peerjs.js emits nothing for a close before the call is open).
  const outsider = await openCaller() // Never joins the room
  await outsider.call(room.peerId)
  const outsiderId = await outsider.page.evaluate(() => window.caller.peer.id)
  await eventually(
    () => closedCalls(room.page).then((ids) => ids.includes(outsiderId)),
    true
  )

  // A member's call right after is answered, so the refusal was a decision
  // about the outsider, not a stuck call path
  const member = await openCaller()
  await member.join('outsider')
  await member.call(room.peerId)
  const memberId = await member.page.evaluate(() => window.caller.peer.id)
  await eventually(member.answered, 1)
  assert.equal(await outsider.answered(), 0)
  assert.deepEqual(await closedCalls(room.page), [outsiderId])
  assert.ok(!(await closedCalls(room.page)).includes(memberId))
  assert.deepEqual(await answeredCalls(room.page), [memberId])
  await eventually(status(room.page), '2nd in the room')
})

void test('an outside call that beats the roster answer is turned down when it loads', async () => {
  // The member joins first, so the page's held roster answer names them and
  // the drain below decides both calls from the roster alone - not from a
  // member-joined notification overtaking the held answer
  const member = await openCaller()
  await member.join('early-outsider')
  const room = await openRoom('early-outsider', [
    heldJoinAnswer,
    recordRoomCalls
  ])
  await join(room) // Joined at the server; its roster answer is still held
  const outsider = await openCaller() // Never joins the room

  // Both calls arrive before the roster and wait for it. When it loads, the
  // member's is answered and the outsider's is closed by the same pass, so
  // neither is left waiting.
  await outsider.call(room.peerId)
  await member.call(room.peerId)
  const outsiderId = await outsider.page.evaluate(() => window.caller.peer.id)
  const memberId = await member.page.evaluate(() => window.caller.peer.id)
  // Sending the offers does not wait for the room page to process them; both
  // must have arrived (and queued) before the roster lands, or the drain
  // loop under test never runs
  await eventually(
    () =>
      incomingCalls(room.page).then(
        (ids) => ids.includes(outsiderId) && ids.includes(memberId)
      ),
    true
  )
  // Still waiting: neither call answered nor closed, and the held answer
  // names the member - the drain below is what decides both calls
  assert.deepEqual(await closedCalls(room.page), [])
  assert.deepEqual(await answeredCalls(room.page), [])
  assert.deepEqual(await heldAnswers(room.page), [[null, [memberId]]])
  await room.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  await eventually(member.answered, 1)
  await eventually(
    () => closedCalls(room.page).then((ids) => ids.includes(outsiderId)),
    true
  )
  assert.equal(await outsider.answered(), 0)
  assert.ok(!(await closedCalls(room.page)).includes(memberId))
  assert.deepEqual(await answeredCalls(room.page), [memberId])
  await eventually(status(room.page), '2nd in the room')
})

void test('a Join buffered while disconnected is cancelled by Leave', async () => {
  const room = await openRoom('buffered-join', [
    heldJoinAnswer,
    recordRoomCalls
  ])
  await join(room)
  await room.page.waitForFunction(() => window.heldJoinAnswers.length === 1)
  await room.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  await eventually(status(room.page), '1st in the room')

  // Leave cleanly while connected: the server forgets the page
  const from = ready(server, 'server').output().length
  await room.page.click('#call') // Leave
  assert.deepEqual(await controls(room.page), beforeJoining('buffered-join'))
  await ready(server, 'server').waitForOutput(
    `user: ${room.peerId} - left: buffered-join`,
    from
  )

  // Disconnect the socket: it can no longer send. Join now buffers the
  // packet and registers its ack - observed, not inferred
  await room.page.evaluate(() => window.roomSocket.disconnect())
  const beforeBuffered = await room.page.evaluate(
    () => window.joinAttempts.length
  )
  await room.page.click('#call') // Join, buffered
  // Admission takes the room lock first, so the emit lands in the
  // buffer a moment after the click
  await room.page.waitForFunction(
    (n) => window.joinAttempts.length > n,
    beforeBuffered
  )
  assert.deepEqual(
    await room.page.evaluate(() => {
      const packet = window.roomSocket.sendBuffer[0]?.data as
        unknown[] | undefined
      return {
        connected: window.roomSocket.connected,
        event: packet?.[0],
        buffered: window.roomSocket.sendBuffer.length
      }
    }),
    { connected: false, event: 'join-room', buffered: 1 }
  )
  const attempt = await room.page.evaluate(() => window.joinAttempts.length)

  // Watch the socket before Leave: the connect listener proves the
  // replacement connection by its new id, and the outgoing hook sees
  // every event packet the reconnect flush sends
  const oldSocketId = await room.page.evaluate(() => {
    window.outgoingPackets = []
    window.roomSocket.onAnyOutgoing((event) =>
      window.outgoingPackets.push(String(event))
    )
    const old = window.roomSocket.id
    window.roomSocket.once('connect', () => {
      window.reconnectedAs = window.roomSocket.id
    })
    return old
  })

  // Leave retires the attempt and purges its buffered Join: observed
  // synchronously inside the click, before any reconnect flush
  const flushed = ready(server, 'server').output().length
  assert.deepEqual(
    await room.page.evaluate(() => {
      document.querySelector<HTMLElement>('#call')?.click()
      return window.roomSocket.sendBuffer.map(
        (packet) => (packet.data as unknown[])[0]
      )
    }),
    []
  )
  assert.deepEqual(await controls(room.page), beforeJoining('buffered-join'))

  // The purged attempt's acknowledgement still resolves: its timeout
  // error, in this already-disconnected state. The error alone would
  // not prove cancellation; the purge assertion above and the flush
  // log below do that
  await room.page.waitForFunction(
    (id) => window.joinAttempts[id - 1]?.outcome !== undefined,
    attempt
  )
  const outcome = await room.page.evaluate(
    (id) => window.joinAttempts[id - 1].outcome,
    attempt
  )
  assert.ok(outcome && 'error' in outcome)
  assert.match(outcome.error, /timed out/)

  // The replacement connection is a new socket whose flush carried no
  // join-room, and the server never re-adds the page
  await room.page.waitForFunction(
    (old) => window.reconnectedAs !== undefined && window.reconnectedAs !== old,
    oldSocketId
  )
  assert.deepEqual(
    await room.page.evaluate(() =>
      window.outgoingPackets.filter((event) => event === 'join-room')
    ),
    []
  )
  assert.ok(
    !ready(server, 'server')
      .output()
      .slice(flushed)
      .includes(`user: ${room.peerId} - joined: buffered-join`)
  )

  // A later joiner: the server does not name the departed page
  const joiner = await openRoom('buffered-join', [
    heldJoinAnswer,
    recordRoomCalls
  ])
  await join(joiner)
  await joiner.page.waitForFunction(() => window.heldJoinAnswers.length === 1)
  assert.deepEqual(await heldAnswers(joiner.page), [[null, []]])
  await joiner.page.evaluate(() => {
    window.releaseJoinAnswer()
  })

  // The page's next Join is a first Join again: the participant hears
  // the announcement and calls the page itself. The call records are
  // cleared before the rejoin click, so a call from the phantom era
  // could not satisfy this
  await joiner.page.evaluate(() => {
    window.outgoingConns.length = 0
  })
  await room.page.click('#call') // Join again
  await room.page.waitForFunction(() => window.heldJoinAnswers.length === 1)
  assert.deepEqual(await heldAnswers(room.page), [[null, [joiner.peerId]]])
  await room.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  await joiner.page.waitForFunction(
    (peerId) => window.outgoingConns.some((conn) => conn.peer === peerId),
    room.peerId
  )
  await room.page.waitForFunction(
    (peerId) => window.answeredCalls.includes(peerId),
    joiner.peerId
  )
  await eventually(status(room.page), '2nd in the room')
})

void test('a Join pending when the room connection dies uncleanly is retired and never flushed', async () => {
  const room = await openRoom('unclean-death', heldJoinAnswer)
  await room.page.waitForFunction(
    () => !document.querySelector<HTMLButtonElement>('#call')?.disabled
  )

  // Admission is Pending while the room-lock step runs; the transport
  // drops abruptly in the same task, before any Join packet can leave
  const from = ready(server, 'server').output().length
  await room.page.evaluate(() => {
    document.querySelector<HTMLElement>('#call')?.click()
    window.roomSocket.io.engine.close()
  })

  // The synchronous disconnect dispatch retired the admission: nothing
  // buffered survives, capture stops, and the page shows the Lost state
  // with Join available again
  await eventually(status(room.page), 'Connection lost - press Join to rejoin')

  // The room connection returns on a new socket; the retired attempt
  // never flushed a Join onto it
  await ready(server, 'server').waitForOutput('- connected', from)
  assert.ok(
    !ready(server, 'server')
      .output()
      .slice(from)
      .includes('- joined: unclean-death')
  )

  // The retired attempt released the room lock: a second tab can take
  // the room while this page still waits for its fresh Join click
  const second = await openRoom('unclean-death')
  await join(second)
  await eventually(status(second.page), '1st in the room')
  await second.page.click('#call') // Leave, returning the lock
  await eventually(status(second.page), 'Press Join to start the call')

  // A fresh Join click on the retired page runs the full admission path
  await room.page.click('#call')
  await room.page.waitForFunction(() => window.heldJoinAnswers.length === 1)
  await room.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  await eventually(status(room.page), '1st in the room')
})

void test('a Join buffered without Leave succeeds on its original attempt', async () => {
  const room = await openRoom('buffered-rejoin', [
    heldJoinAnswer,
    recordRoomCalls
  ])
  await join(room)
  await room.page.waitForFunction(() => window.heldJoinAnswers.length === 1)
  await room.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  await eventually(status(room.page), '1st in the room')

  const left = ready(server, 'server').output().length
  await room.page.click('#call') // Leave
  await ready(server, 'server').waitForOutput(
    `user: ${room.peerId} - left: buffered-rejoin`,
    left
  )

  await room.page.evaluate(() => window.roomSocket.disconnect())
  const beforeBuffered = await room.page.evaluate(
    () => window.joinAttempts.length
  )
  await room.page.click('#call') // Join, buffered
  // Admission takes the room lock first, so the emit lands in the
  // buffer a moment after the click
  await room.page.waitForFunction(
    (n) => window.joinAttempts.length > n,
    beforeBuffered
  )
  const attempt = await room.page.evaluate(() => window.joinAttempts.length)
  assert.deepEqual(
    await room.page.evaluate(() => window.roomSocket.sendBuffer.length),
    1
  )

  // No Leave: the original attempt stays live, the reconnect flushes
  // it, and its own answer arrives - no timeout recorded
  await room.page.evaluate(() => window.roomSocket.connect())
  await room.page.waitForFunction(
    (id) => window.joinAttempts[id - 1]?.outcome !== undefined,
    attempt
  )
  const outcome = await room.page.evaluate(
    (id) => window.joinAttempts[id - 1].outcome,
    attempt
  )
  assert.ok(outcome && 'answer' in outcome)
  await room.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  await eventually(status(room.page), '1st in the room')
})

void test('a buffered Join lost before reconnect is retried, its loss recorded', async () => {
  const room = await openRoom('buffered-loss', [
    heldJoinAnswer,
    recordRoomCalls
  ])
  await join(room)
  await room.page.waitForFunction(() => window.heldJoinAnswers.length === 1)
  await room.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  await eventually(status(room.page), '1st in the room')

  const left = ready(server, 'server').output().length
  await room.page.click('#call') // Leave
  await ready(server, 'server').waitForOutput(
    `user: ${room.peerId} - left: buffered-loss`,
    left
  )

  await room.page.evaluate(() => window.roomSocket.disconnect())
  const beforeBuffered = await room.page.evaluate(
    () => window.joinAttempts.length
  )
  await room.page.click('#call') // Join, buffered
  // Admission takes the room lock first, so the emit lands in the
  // buffer a moment after the click
  await room.page.waitForFunction(
    (n) => window.joinAttempts.length > n,
    beforeBuffered
  )
  const attempt = await room.page.evaluate(() => window.joinAttempts.length)

  // The test itself drops the packet, the over-purge the control above
  // exists to catch: the original attempt can only time out, and the
  // retry loop still joins the page about 7 seconds later
  await room.page.evaluate(() => {
    window.roomSocket.sendBuffer.length = 0
    window.roomSocket.connect()
  })
  await room.page.waitForFunction(
    (id) => window.joinAttempts[id - 1]?.outcome !== undefined,
    attempt
  )
  const lost = await room.page.evaluate(
    (id) => window.joinAttempts[id - 1].outcome,
    attempt
  )
  assert.ok(lost && 'error' in lost)
  assert.match(lost.error, /timed out/)

  // The retry's own tagged attempt succeeds on a fresh answer
  await room.page.waitForFunction(
    (id) =>
      window.joinAttempts.length > id && window.heldJoinAnswers.length === 1,
    attempt
  )
  assert.deepEqual(await heldAnswers(room.page), [[null, []]])
  await room.page.evaluate(() => {
    window.releaseJoinAnswer()
  })
  await eventually(status(room.page), '1st in the room')
})

void test('a page that has not joined makes no call when a joiner is announced', async () => {
  const room = await openRoom('stray-member', [heldJoinAnswer, recordRoomCalls])

  // Register the page at the server directly, while it shows Join: no
  // callback, so the server joins the socket without replying
  await room.page.evaluate(
    ({ name, peerId }) => {
      window.roomSocket.emit('join-room', name, peerId)
    },
    { name: room.name, peerId: room.peerId }
  )
  await ready(server, 'server').waitForOutput(
    `user: ${room.peerId} - joined: stray-member`
  )

  // The page's own handler runs first, so by the time this listener
  // records the announcement any call it made would be recorded too
  await room.page.evaluate(() => {
    window.announcedPeers = []
    window.roomSocket.on('user-connected', (peerId) => {
      window.announcedPeers.push(String(peerId))
    })
  })

  const joiner = await openRoom('stray-member', [
    heldJoinAnswer,
    recordRoomCalls
  ])
  await join(joiner)
  await joiner.page.waitForFunction(() => window.heldJoinAnswers.length === 1)
  // Positive control: the roster names the page
  assert.deepEqual(await heldAnswers(joiner.page), [[null, [room.peerId]]])
  await joiner.page.evaluate(() => {
    window.releaseJoinAnswer()
  })

  // The announcement reached the page - and it made no call. Without
  // the joined guard this fails with the joiner's id recorded, which
  // doubles as the call-recording hook's positive control
  await room.page.waitForFunction(
    (peerId) => window.announcedPeers.includes(peerId),
    joiner.peerId
  )
  assert.deepEqual(
    await room.page.evaluate(() =>
      window.outgoingConns.map((conn) => conn.peer)
    ),
    []
  )
})

void test('a browser without Web Locks cannot join, and says so', async () => {
  const context = await ready(browser, 'browser').newContext({
    baseURL: ready(server, 'server').url
  })
  contexts.push(context)
  await context.addInitScript(record)
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'locks', {
      value: undefined,
      configurable: true
    })
  })
  const page = await context.newPage()
  await page.goto('/room/no-locks')

  // The unsupported state blocks Join with its own error, distinct from the
  // same-name-tab Blocked state
  const errorShows = async () =>
    ((await page.locator('#error').textContent()) ?? '').includes(
      'Pinto needs the Web Locks API to keep one tab per room, and this browser does not have it. Joining is disabled.'
    )
  await eventually(errorShows, true, 10_000)

  // The button must stay disabled even with the pairing connection open:
  // wait for the peer server's OPEN message, which room.js answers with a
  // render, so the disabled check cannot pass on peer-not-open alone
  const peerOpened = async () =>
    page.evaluate(() =>
      window.recorded.peerMessages.some((message) =>
        message.includes('"type":"OPEN"')
      )
    )
  await eventually(peerOpened, true, 10_000)
  assert.equal(await page.locator('#call').isDisabled(), true)
})

void test('a room connection that never opens exhausts into the connection-error state', async () => {
  const context = await ready(browser, 'browser').newContext({
    baseURL: ready(server, 'server').url
  })
  context.setDefaultTimeout(10_000)
  contexts.push(context)
  await context.addInitScript(record)
  // The room transport cannot establish: polling aborted, websocket closed
  await context.route(/\/socket\.io\/\?/, (route) => route.abort())
  await context.routeWebSocket(/socket\.io/, (ws) => ws.close())
  const page = await context.newPage()
  const idResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/peerjs/id'
  )
  const from = ready(server, 'server').output().length
  await page.goto('/room/never-opens')
  await idResponse

  // Six attempts come and go, then the page says so instead of showing a
  // normal prompt that could never work
  const errorShows = async () =>
    ((await page.locator('#error').textContent()) ?? '').includes(
      'The connection to the room could not be restored. Press Join to try again.'
    )
  await eventually(errorShows, true, 30_000)
  assert.equal(await status(page)(), 'Press Join to start the call')

  // No connection ever reached the server, and no seventh attempt follows
  assert.ok(
    !ready(server, 'server').output().slice(from).includes('- connected')
  )
  await sleep(1_000)
  assert.ok(
    !ready(server, 'server').output().slice(from).includes('- connected')
  )
})

void test('a fresh Join after transport exhaustion re-opens the connection and joins', async () => {
  const context = await ready(browser, 'browser').newContext({
    baseURL: ready(server, 'server').url
  })
  context.setDefaultTimeout(10_000)
  contexts.push(context)
  await context.addInitScript(record)
  await context.route(/\/socket\.io\/\?/, (route) => route.abort())
  await context.routeWebSocket(/socket\.io/, (ws) => ws.close())
  const page = await context.newPage()
  const idResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/peerjs/id'
  )
  const from = ready(server, 'server').output().length
  await page.goto('/room/exhausted-rejoin')
  const peerId = (await (await idResponse).text()).trim()

  // Exhaustion first, then the network returns; the fresh Join click
  // re-opens the terminal transport and runs the full admission path
  const errorShows = async () =>
    ((await page.locator('#error').textContent()) ?? '').includes(
      'The connection to the room could not be restored. Press Join to try again.'
    )
  await eventually(errorShows, true, 30_000)
  await context.unrouteAll()
  await page.click('#call')
  await eventually(status(page), '1st in the room', 30_000)

  // Exactly one new connection carried exactly one admission, and it is
  // this page's: no stale packet rode the revival
  const out = ready(server, 'server').output().slice(from)
  assert.equal(
    out.split('\n').filter((l) => l.includes('- connected')).length,
    1
  )
  assert.ok(out.includes(`user: ${peerId} - joined: exhausted-rejoin`))
  assert.equal(out.split('\n').filter((l) => l.includes('- joined')).length, 1)
})

void test('a second tab joining the same room is Blocked and never emits', async () => {
  // Two tabs of one browser: one shared context, so the room lock
  // (Web Locks, per storage partition) covers both pages
  const context = await ready(browser, 'browser').newContext({
    baseURL: ready(server, 'server').url
  })
  context.setDefaultTimeout(10_000)
  contexts.push(context)
  await context.addInitScript(record)
  const openTab = async (): Promise<Room> => {
    const page = await context.newPage()
    const idResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/peerjs/id'
    )
    await page.goto('/room/two-tabs')
    const peerId = (await (await idResponse).text()).trim()
    await page.locator('#call:enabled').waitFor()
    return { page, name: 'two-tabs', peerId }
  }
  const first = await openTab()
  await join(first)

  // The room lock refuses the second tab's Join before any packet leaves:
  // the Blocked state, Join disabled, a Try again link, and no emission
  const second = await openTab()
  const from = ready(server, 'server').output().length
  await second.page.click('#call')
  await eventually(status(second.page), 'This room is open in another tab')
  await second.page.locator('#call:disabled').waitFor()
  await second.page.locator('#error a', { hasText: 'Try again' }).waitFor()
  assert.ok(
    !ready(server, 'server').output().slice(from).includes('- joined: two-tabs')
  )

  // Once the first tab leaves, the lock is free: the second tab's
  // Try again reloads it, and its fresh Join completes admission
  const left = ready(server, 'server').output().length
  await first.page.click('#call')
  await ready(server, 'server').waitForOutput(
    `user: ${first.peerId} - left: two-tabs`,
    left
  )
  const retryId = second.page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/peerjs/id'
  )
  await second.page.click('#error a')
  const retryPeerId = (await (await retryId).text()).trim()
  await second.page.locator('#call:enabled').waitFor()
  await join({ page: second.page, name: 'two-tabs', peerId: retryPeerId })
})

void test('a room link with a trailing slash joins the same room', async () => {
  const page = await newPage()
  const idResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/peerjs/id'
  )
  // One final literal slash is link formatting, not part of the name
  await page.goto('/room/trailing-slash-link/')
  const peerId = await (await idResponse).text()
  await page.locator('#call:enabled').waitFor()
  const from = ready(server, 'server').output().length
  await page.click('#call')
  await ready(server, 'server').waitForOutput(
    `user: ${peerId} - joined: trailing-slash-link`,
    from
  )
  assert.equal((await controls(page)).heading, 'You are in trailing-slash-link')
})

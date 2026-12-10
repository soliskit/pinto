import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { after, before, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { io, type Socket } from 'socket.io-client'
import { eventually, freePort, startServer, type Server } from './helpers.ts'

void describe('with the default settings', () => {
  let server: Server
  before(async () => {
    server = await startServer({ PINTO_TEST_TIMINGS: '' })
  })
  after(async () => {
    await server.stop()
  })

  const get = (path: string) => fetch(server.url + path)

  void describe('web client', () => {
    void test('serves the home page at /', async () => {
      const response = await get('/')
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type') ?? '', /^text\/html/)
      assert.match(
        await response.text(),
        /<script type="module" src="\/home.js">/
      )
    })

    void test('serves the room page for any name inside the rule', async () => {
      for (const path of ['/room/lobby', '/room/Team%201-b']) {
        const response = await get(path)
        assert.equal(response.status, 200, path)
        assert.match(
          await response.text(),
          /<script type="module" src="\/room.js">/
        )
      }
    })

    void test('serves the files in public/', async () => {
      const types: Record<string, RegExp> = {
        '/home.js': /^text\/javascript/,
        '/room.js': /^text\/javascript/,
        '/element.js': /^text\/javascript/,
        '/ordinal.js': /^text\/javascript/,
        '/style.css': /^text\/css/,
        '/no-video.svg': /^image\/svg\+xml/,
        '/favicon.ico': /^image\//
      }
      for (const [path, type] of Object.entries(types)) {
        const response = await get(path)
        assert.equal(response.status, 200, path)
        assert.match(response.headers.get('content-type') ?? '', type, path)
      }
    })

    void test('serves the Socket.IO browser client', async () => {
      const response = await get('/socket.io/socket.io.min.js')
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type') ?? '', /javascript/)
    })

    void test('answers other paths with 404', async () => {
      assert.equal((await get('/nothing-here')).status, 404)
    })

    void test('the pages send the security headers', async () => {
      for (const path of ['/', '/index.html', '/room/lobby']) {
        const response = await get(path)
        const csp = response.headers.get('content-security-policy') ?? ''
        assert.match(csp, /default-src 'none'/, path)
        assert.match(csp, /script-src 'self';/, path)
        assert.match(csp, /frame-ancestors 'none'/, path)
        assert.match(csp, /connect-src 'self'/, path)
        assert.equal(
          response.headers.get('x-content-type-options'),
          'nosniff',
          path
        )
        assert.equal(response.headers.get('x-frame-options'), 'DENY', path)
      }
    })

    void test('the script policy allows only self-hosted scripts', async () => {
      const response = await get('/room/lobby')
      const html = await response.text()
      const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      assert.equal(
        inline.length,
        0,
        'the served room page has no inline script'
      )
      const csp = response.headers.get('content-security-policy') ?? ''
      assert.match(
        csp,
        /script-src 'self';/,
        'the served policy allows only self-hosted scripts'
      )
      assert.doesNotMatch(
        csp,
        /sha256-/,
        'the served policy carries no inline-script hash'
      )
    })

    void test('other responses stay outside the page policy', async () => {
      for (const path of ['/style.css', '/config']) {
        const response = await get(path)
        assert.equal(
          response.headers.get('content-security-policy'),
          null,
          path
        )
      }
      // Error answers keep the framework's own minimal policy, unchanged
      const missing = await get('/nothing-here')
      assert.equal(
        missing.headers.get('content-security-policy'),
        "default-src 'none'"
      )
    })

    void test('application responses do not advertise the server framework', async () => {
      for (const path of [
        '/',
        '/index.html',
        '/room/lobby',
        '/room.html',
        '/style.css',
        '/config',
        '/nothing-here'
      ]) {
        const response = await get(path)
        assert.equal(response.headers.get('x-powered-by'), null, path)
      }
    })

    void test('the socket sources come from authorized configuration', async () => {
      const port = new URL(server.url).port
      if (process.env.RENDER_EXTERNAL_HOSTNAME === undefined) {
        const csp =
          (await get('/')).headers.get('content-security-policy') ?? ''
        assert.ok(csp.includes(`ws://localhost:${port}`), csp)
        assert.ok(csp.includes(`ws://127.0.0.1:${port}`), csp)
        assert.ok(!csp.includes('wss://'), csp)
      }
      const deployed = await startServer({
        RENDER_EXTERNAL_HOSTNAME: 'pinto.onrender.com'
      })
      try {
        const csp =
          (await fetch(deployed.url + '/')).headers.get(
            'content-security-policy'
          ) ?? ''
        assert.ok(
          csp.includes("connect-src 'self' wss://pinto.onrender.com"),
          csp
        )
        assert.ok(!csp.includes('ws://localhost'), csp)
      } finally {
        await deployed.stop()
      }
      const malformed = await startServer({
        RENDER_EXTERNAL_HOSTNAME: 'bad"; drop'
      })
      try {
        const csp =
          (await fetch(malformed.url + '/')).headers.get(
            'content-security-policy'
          ) ?? ''
        const directive = csp
          .split('; ')
          .find((part) => part.startsWith('connect-src'))
        assert.equal(directive, "connect-src 'self'", csp)
      } finally {
        await malformed.stop()
      }
    })
  })

  void test('/config gives a public STUN server', async () => {
    assert.deepEqual(await (await get('/config')).json(), {
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
    })
  })

  void test('/config serves the shortened timings when asked', async () => {
    const timed = await startServer({ PINTO_TEST_TIMINGS: '1' })
    try {
      assert.deepEqual(await (await fetch(`${timed.url}/config`)).json(), {
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
        timings: {
          joinRetryMs: 200,
          requestTimeoutMs: 500,
          transportRetryDelayMs: 50,
          transportRetryDelayMaxMs: 100,
          pendingCallTimeoutMs: 2_000
        }
      })
    } finally {
      await timed.stop()
    }
  })

  void describe('Socket.IO', () => {
    const sockets: Socket[] = []
    after(() => {
      for (const socket of sockets) socket.disconnect()
    })

    /**
     * Connects over WebSocket only. Records the room events it receives.
     */
    async function connect() {
      const socket = io(server.url, {
        transports: ['websocket'],
        forceNew: true,
        reconnection: false
      })
      sockets.push(socket)
      const events = { connected: [] as string[], disconnected: [] as string[] }
      socket.on('user-connected', (id: string) => events.connected.push(id))
      socket.on('user-disconnected', (id: string) =>
        events.disconnected.push(id)
      )
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve)
        socket.once('connect_error', reject)
      })
      return { socket, events }
    }

    async function join(socket: Socket, room: string, peerId: string) {
      socket.emit('join-room', room, peerId)
      await server.waitForOutput(
        `${String(socket.id)} - user: ${peerId} - joined: ${room}`
      )
    }

    /** Resolves when `socket` receives `event`, with its argument */
    function next(socket: Socket, event: string): Promise<string> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(Error(`${event} never arrived`))
        }, 5_000)
        socket.once(event, (value: string) => {
          clearTimeout(timer)
          resolve(value)
        })
      })
    }

    void test('join-room tells everyone else in that room, and nobody else', async () => {
      const [a, b, c, d, e] = await Promise.all(
        Array.from({ length: 5 }, connect)
      )
      await join(a.socket, 'one', 'peer-a')
      await join(c.socket, 'two', 'peer-c')

      const bJoined = next(a.socket, 'user-connected')
      await join(b.socket, 'one', 'peer-b')
      assert.equal(await bJoined, 'peer-b')

      // Each socket gets its events in order, so once c hears about d, it
      // would already have heard about b if the server had told it
      const dJoined = next(c.socket, 'user-connected')
      await join(d.socket, 'two', 'peer-d')
      await dJoined

      const eJoined = next(b.socket, 'user-connected')
      await join(e.socket, 'one', 'peer-e')
      await eJoined

      assert.deepEqual(a.events.connected, ['peer-b', 'peer-e'])
      assert.deepEqual(b.events.connected, ['peer-e'])
      assert.deepEqual(c.events.connected, ['peer-d'])
    })

    void test('each join of an id gets the next epoch, announced and in the roster', async () => {
      const [a, b] = await Promise.all([connect(), connect()])
      await join(a.socket, 'epoch-room', 'peer-a')
      const heard = (socket: Socket) =>
        new Promise<unknown[]>((resolve) => {
          socket.once('user-connected', (id: string, epoch: unknown) => {
            resolve([id, epoch])
          })
        })
      const first = heard(a.socket)
      await join(b.socket, 'epoch-room', 'peer-b')
      assert.deepEqual(await first, ['peer-b', 1])
      // A rejoin after a drop is a new session: the next epoch
      b.socket.disconnect()
      await server.waitForOutput('user: peer-b - left: epoch-room (')
      const b2 = await connect()
      const second = heard(a.socket)
      await join(b2.socket, 'epoch-room', 'peer-b')
      assert.deepEqual(await second, ['peer-b', 2])
      // A newcomer learns the current epochs in its roster answer
      const c = await connect()
      const roster = (await c.socket.emitWithAck(
        'join-room',
        'epoch-room',
        'peer-c'
      )) as unknown
      assert.deepEqual(roster, [
        ['peer-a', 1],
        ['peer-b', 2]
      ])
    })

    void test('epochs die with their room, so an emptied room starts again at epoch 1', async () => {
      const a = await connect()
      await join(a.socket, 'epoch-emptied', 'peer-a')
      a.socket.disconnect()
      await server.waitForOutput('user: peer-a - left: epoch-emptied (')
      const [b, c] = await Promise.all([connect(), connect()])
      await join(b.socket, 'epoch-emptied', 'peer-a')
      const roster = (await c.socket.emitWithAck(
        'join-room',
        'epoch-emptied',
        'peer-c'
      )) as unknown
      assert.deepEqual(roster, [['peer-a', 1]])
    })

    void test('leaving tells the room', async () => {
      const [a, b, c, d] = await Promise.all(Array.from({ length: 4 }, connect))
      await join(a.socket, 'three', 'peer-a')
      await join(b.socket, 'three', 'peer-b')
      await join(c.socket, 'four', 'peer-c')
      await join(d.socket, 'four', 'peer-d')

      const bLeft = next(a.socket, 'user-disconnected')
      b.socket.disconnect()
      assert.equal(await bLeft, 'peer-b')
      await server.waitForOutput(`user: peer-b - left: three (`)

      const dLeft = next(c.socket, 'user-disconnected')
      d.socket.disconnect()
      await dLeft

      assert.deepEqual(a.events.disconnected, ['peer-b'])
      assert.deepEqual(c.events.disconnected, ['peer-d'])
    })

    void test('departure carries the server-observed cause, not a client-provided one', async () => {
      const [a, b, c] = await Promise.all([connect(), connect(), connect()])
      await join(a.socket, 'departure-cause', 'cause-a')
      await join(b.socket, 'departure-cause', 'cause-b')
      await join(c.socket, 'departure-cause', 'cause-c')
      const departures: unknown[][] = []
      a.socket.on('user-disconnected', (...args: unknown[]) =>
        departures.push(args)
      )
      b.socket.disconnect()
      await eventually(
        () => Promise.resolve(departures),
        [['cause-b', 'client namespace disconnect']]
      )
      c.socket.io.engine.close()
      await eventually(
        () => Promise.resolve(departures),
        [
          ['cause-b', 'client namespace disconnect'],
          ['cause-c', 'transport close']
        ]
      )
    })

    void test('ignores join-room without a room name and peer id', async () => {
      const [a, late] = await Promise.all([connect(), connect()])
      await join(a.socket, 'five', 'peer-a')

      const invalid: unknown[][] = [
        [],
        ['five'],
        ['five', 42],
        ['five', ''],
        ['', 'peer-x'],
        [{ room: 'five' }, 'peer-x']
      ]
      for (const args of invalid) late.socket.emit('join-room', ...args)
      const lateJoined = next(a.socket, 'user-connected')
      await join(late.socket, 'five', 'peer-late')
      assert.equal(await lateJoined, 'peer-late')

      // Nothing reached the room before the valid join
      assert.deepEqual(a.events.connected, ['peer-late'])
      assert.match(
        server.output(),
        new RegExp(
          `${String(late.socket.id)} - join-room needs a roomId and userId`
        )
      )
      // And the server is still up
      assert.equal((await get('/config')).status, 200)
    })

    void test('a second connection claiming an id already in the room is refused', async () => {
      const [a, b, stranger] = await Promise.all(
        Array.from({ length: 3 }, connect)
      )
      await join(a.socket, 'dup', 'peer-a')
      await join(b.socket, 'dup', 'peer-b')

      // The stranger is refused (answered with null) and never told to the room
      const refused = (await stranger.socket.emitWithAck(
        'join-room',
        'dup',
        'peer-b'
      )) as unknown
      assert.equal(refused, null)
      await server.waitForOutput(
        `${String(stranger.socket.id)} - join-room refused: id already in room`
      )
      // Its disconnect ends nothing: b's membership belongs to b's socket.
      // A fresh connection as a different id works normally
      stranger.socket.disconnect()
      const [other] = await Promise.all([connect()])
      const strangerHeard = next(a.socket, 'user-connected')
      await join(other.socket, 'dup', 'peer-stranger')
      await strangerHeard
      assert.deepEqual(a.events.connected, ['peer-b', 'peer-stranger'])
      assert.deepEqual(a.events.disconnected, [])

      // Once b really leaves, the id is free and can be claimed again
      const bLeft = next(a.socket, 'user-disconnected')
      b.socket.disconnect()
      assert.equal(await bLeft, 'peer-b')
      await server.waitForOutput(`user: peer-b - left: dup (`)
      const [c] = await Promise.all([connect()])
      await join(c.socket, 'dup', 'peer-b')
      await eventually(() => Promise.resolve(a.events.connected.length), 3)
      assert.deepEqual(a.events.connected, [
        'peer-b',
        'peer-stranger',
        'peer-b'
      ])
      assert.deepEqual(a.events.disconnected, ['peer-b'])
    })

    void test('join-room holds raw clients to the room-name rule', async () => {
      const [a, b, c] = await Promise.all(Array.from({ length: 3 }, connect))
      await join(a.socket, 'validroom', 'peer-a')
      // Spaces are inside the rule: the boundary case stays accepted
      const roster = (await b.socket.emitWithAck(
        'join-room',
        'bad name',
        'peer-b'
      )) as string[]
      assert.deepEqual(roster, [])
      // Exactly 40 characters is inside the rule
      assert.deepEqual(
        await b.socket.emitWithAck('join-room', 'a'.repeat(40), 'peer-b40'),
        []
      )
      const heard = next(a.socket, 'user-connected')
      await join(b.socket, 'validroom', 'peer-b2')
      assert.equal(await heard, 'peer-b2')

      const refused: [string, string][] = [
        ['a'.repeat(41), 'peer-long'], // over the 40-character rule
        ['bad/name', 'peer-slash'], // slash, outside the alphabet
        ['room\u{1F389}', 'peer-emoji'], // emoji, outside the alphabet
        ['line\nbreak', 'peer-newline'], // newline, outside the alphabet
        ['caf\u00e9', 'peer-accent'], // accented letter: ASCII letters only
        ['\u65e5\u672c\u8a9e', 'peer-nonlatin'], // non-Latin: ASCII only
        ['   ', 'peer-spaces'], // trims to empty
        ['', 'peer-empty'] // empty: refused with the reason like any other
      ]
      for (const [name, id] of refused) {
        const answer = (await c.socket.emitWithAck(
          'join-room',
          name,
          id
        )) as unknown
        assert.equal(
          answer,
          'Room names can use letters (A-Z), numbers, spaces and dashes, up to 40 characters.',
          name
        )
      }
      await server.waitForOutput('join-room refused: name outside the rule')
      // None of the refused names reached a room
      assert.deepEqual(a.events.connected, ['peer-b2'])
      assert.deepEqual(a.events.disconnected, [])
    })

    void test('join-room refuses a new id past the per-connection cap, with a shown reason', async () => {
      const c = await connect()
      for (let i = 0; i < 16; i++) {
        const roster = (await c.socket.emitWithAck(
          'join-room',
          `cap-room-${String(i % 4)}`,
          `cap-id-${String(i)}`
        )) as unknown
        assert.ok(Array.isArray(roster), `join ${String(i)}`)
      }
      // A repeat join with an id it already holds is not a new id
      const again = (await c.socket.emitWithAck(
        'join-room',
        'cap-room-0',
        'cap-id-0'
      )) as unknown
      assert.ok(Array.isArray(again))
      const refused = (await c.socket.emitWithAck(
        'join-room',
        'cap-room-fresh',
        'cap-id-16'
      )) as unknown
      assert.equal(
        refused,
        'This connection has joined too many rooms or ids. Reload the page to start again.'
      )
      await server.waitForOutput('join-room refused: too many ids')
      // The refusal made no room: another connection joins it alone
      const other = await connect()
      const roster = (await other.socket.emitWithAck(
        'join-room',
        'cap-room-fresh',
        'cap-other'
      )) as unknown
      assert.deepEqual(roster, [])
    })

    void test('join-room refuses an id outside the connection id rule, with a shown reason', async () => {
      const c = await connect()
      const refused = (await c.socket.emitWithAck(
        'join-room',
        'id-rule-room',
        'not a valid id!'
      )) as unknown
      assert.equal(
        refused,
        'That id cannot join. Reload the page to start with a fresh one.'
      )
      await server.waitForOutput('join-room refused: id outside the rule')
      // The refusal made no room entry: another connection joins it alone
      const other = await connect()
      const roster = (await other.socket.emitWithAck(
        'join-room',
        'id-rule-room',
        'id-other'
      )) as unknown
      assert.deepEqual(roster, [])
    })

    void test('join-room refuses a newcomer past the room member limit, but lets a member rejoin', async () => {
      const members = await Promise.all(Array.from({ length: 20 }, connect))
      for (const [i, m] of members.entries()) {
        const roster = (await m.socket.emitWithAck(
          'join-room',
          'crowded',
          `member-${String(i)}`
        )) as unknown
        assert.ok(Array.isArray(roster), `join ${String(i)}`)
      }
      const newcomer = await connect()
      const refused = (await newcomer.socket.emitWithAck(
        'join-room',
        'crowded',
        'member-20'
      )) as unknown
      assert.equal(
        refused,
        'This room is full. Try again when someone has left.'
      )
      await server.waitForOutput('join-room refused: room is full')
      // A member already in the room is not a newcomer: its repeat join
      // is answered even while the room is full
      const roster = (await members[0].socket.emitWithAck(
        'join-room',
        'crowded',
        'member-0'
      )) as unknown
      assert.ok(Array.isArray(roster))
      // Another room is unaffected
      const elsewhere = (await newcomer.socket.emitWithAck(
        'join-room',
        'room-with-space',
        'member-20'
      )) as unknown
      assert.deepEqual(elsewhere, [])
    })

    void test('a refused join-room sent without an answer callback is logged and leaves the server working', async () => {
      const refusal = (id: string | undefined, reason: string) =>
        `${String(id)} - join-room refused: ${reason}`
      const [a, other, capped, newcomer, ...members] = await Promise.all(
        Array.from({ length: 24 }, connect)
      )

      // An id outside the connection id rule
      a.socket.emit('join-room', 'noack-rule', 'not a valid id!')
      await server.waitForOutput(refusal(a.socket.id, 'id outside the rule'))

      // An id a second connection already holds in the room
      await join(a.socket, 'noack-dup', 'noack-a')
      other.socket.emit('join-room', 'noack-dup', 'noack-a')
      await server.waitForOutput(refusal(other.socket.id, 'id already in room'))

      // A new id past the per-connection cap
      for (let i = 0; i < 16; i++) {
        await join(
          capped.socket,
          `noack-cap-${String(i % 4)}`,
          `noack-${String(i)}`
        )
      }
      capped.socket.emit('join-room', 'noack-cap-fresh', 'noack-16')
      await server.waitForOutput(refusal(capped.socket.id, 'too many ids'))

      // A newcomer to a full room
      for (const [i, m] of members.entries()) {
        await join(m.socket, 'noack-crowd', `noack-member-${String(i)}`)
      }
      newcomer.socket.emit('join-room', 'noack-crowd', 'noack-member-21')
      await server.waitForOutput(refusal(newcomer.socket.id, 'room is full'))

      // Every refusal ran to its end: the connections still get answers
      const roster = (await newcomer.socket.emitWithAck(
        'join-room',
        'noack-after',
        'noack-after-id'
      )) as unknown
      assert.deepEqual(roster, [])
    })

    void test('join-room trims and lowercases names before applying the rule', async () => {
      const [a, b] = await Promise.all([connect(), connect()])
      const roster = (await a.socket.emitWithAck(
        'join-room',
        '  UPPER Case-1  ',
        'peer-a'
      )) as string[]
      assert.deepEqual(roster, [])
      await server.waitForOutput('user: peer-a - joined: upper case-1')
      // The normalized name is the room: the next page joins the same one
      const heard = next(a.socket, 'user-connected')
      const roster2 = (await b.socket.emitWithAck(
        'join-room',
        'upper case-1',
        'peer-b'
      )) as string[]
      assert.deepEqual(roster2, [['peer-a', 1]])
      assert.equal(await heard, 'peer-b')
    })

    void test('a repeat join on the same connection changes nothing', async () => {
      const [a, b] = await Promise.all([connect(), connect()])
      await join(a.socket, 'rejoin', 'peer-a')
      await join(b.socket, 'rejoin', 'peer-b')

      // Answered with the roster again, but not logged or broadcast again
      const roster = (await b.socket.emitWithAck(
        'join-room',
        'rejoin',
        'peer-b'
      )) as string[]
      assert.deepEqual(roster, [['peer-a', 1]])
      assert.deepEqual(a.events.connected, ['peer-b'])
      assert.equal(
        server.output().match(/user: peer-b - joined: rejoin/g)?.length,
        1
      )
    })

    void test('a newcomer is told who is already in the room', async () => {
      const [a, b, c] = await Promise.all(Array.from({ length: 3 }, connect))
      await join(a.socket, 'roster', 'peer-a')
      await join(b.socket, 'roster', 'peer-b')

      const roster = (await c.socket.emitWithAck(
        'join-room',
        'roster',
        'peer-c'
      )) as [string, number][]
      assert.deepEqual(
        [...roster].sort((x, y) => x[0].localeCompare(y[0])),
        [
          ['peer-a', 1],
          ['peer-b', 1]
        ]
      )
      // And the room still hears about the newcomer itself
      await eventually(() => Promise.resolve(a.events.connected.length), 2)
      assert.deepEqual(a.events.connected, ['peer-b', 'peer-c'])
    })

    void test('the current room call sites name the app room-key helper', async () => {
      // A source-shape guard over the current socket.join / socket.to lines:
      // each must name appRoom. It does not check the helper's
      // implementation, other emit forms, or delivery behavior.
      const source = await readFile(
        fileURLToPath(new URL('../src/index.ts', import.meta.url)),
        'utf8'
      )
      const bare = source
        .split('\n')
        .filter(
          (line) =>
            /socket\.(join|to)\(/.test(line) && !line.includes('appRoom(')
        )
      assert.deepEqual(bare, [])
    })

    void test('only one of two connections racing for the same id is let in', async () => {
      const [a, r1, r2, late] = await Promise.all(
        Array.from({ length: 4 }, connect)
      )
      await join(a.socket, 'race', 'peer-a')

      r1.socket.emit('join-room', 'race', 'peer-race', () => {})
      r2.socket.emit('join-room', 'race', 'peer-race', () => {})
      await server.waitForOutput('user: peer-race - joined: race')
      await server.waitForOutput('join-room refused: id already in room')
      assert.equal(
        server.output().match(/user: peer-race - joined: race/g)?.length,
        1
      )

      // The room heard about the winner exactly once: a trailing join, which
      // a hears about after everything before it, proves the order
      await join(late.socket, 'race', 'peer-late')
      await eventually(() => Promise.resolve(a.events.connected.length), 2)
      assert.deepEqual(a.events.connected, ['peer-race', 'peer-late'])
    })

    /** Everything `socket` receives as call setup messages, in order */
    function signalsOf(socket: Socket) {
      const received: unknown[][] = []
      socket.on('signal', (...args: unknown[]) => received.push(args))
      return received
    }

    void test('a member sends call setup messages to another member of the room', async () => {
      const [a, b] = await Promise.all(Array.from({ length: 2 }, connect))
      await join(a.socket, 'calls', 'caller-a')
      await join(b.socket, 'calls', 'caller-b')
      const atA = signalsOf(a.socket)
      const atB = signalsOf(b.socket)

      const candidate = { candidate: 'candidate:1 1 udp 1 10.0.0.1 9 typ host' }
      a.socket.emit('signal', 'caller-a', 'caller-b', {
        type: 'offer',
        connectionId: 'mc_one',
        sdp: 'v=0 offer'
      })
      b.socket.emit('signal', 'caller-b', 'caller-a', {
        type: 'answer',
        connectionId: 'mc_one',
        sdp: 'v=0 answer'
      })
      a.socket.emit('signal', 'caller-a', 'caller-b', {
        type: 'candidate',
        connectionId: 'mc_one',
        candidate
      })
      await eventually(() => Promise.resolve([atA.length, atB.length]), [1, 2])
      assert.deepEqual(atB, [
        [
          'caller-a',
          { type: 'offer', connectionId: 'mc_one', sdp: 'v=0 offer' }
        ],
        ['caller-a', { type: 'candidate', connectionId: 'mc_one', candidate }]
      ])
      assert.deepEqual(atA, [
        [
          'caller-b',
          { type: 'answer', connectionId: 'mc_one', sdp: 'v=0 answer' }
        ]
      ])
    })

    void test('only the fields of a call setup message are passed on', async () => {
      const [a, b] = await Promise.all(Array.from({ length: 2 }, connect))
      await join(a.socket, 'calls-fields', 'fields-a')
      await join(b.socket, 'calls-fields', 'fields-b')
      const atB = signalsOf(b.socket)
      a.socket.emit('signal', 'fields-a', 'fields-b', {
        type: 'offer',
        connectionId: 'mc_fields',
        sdp: 'v=0',
        candidate: { candidate: 'ignored for an offer' },
        extra: 'not passed on'
      })
      a.socket.emit('signal', 'fields-a', 'fields-b', {
        type: 'candidate',
        connectionId: 'mc_fields',
        candidate: { candidate: 'kept' },
        sdp: 'ignored for a candidate',
        extra: 'not passed on'
      })
      await eventually(() => Promise.resolve(atB.length), 2)
      assert.deepEqual(atB, [
        ['fields-a', { type: 'offer', connectionId: 'mc_fields', sdp: 'v=0' }],
        [
          'fields-a',
          {
            type: 'candidate',
            connectionId: 'mc_fields',
            candidate: { candidate: 'kept' }
          }
        ]
      ])
    })

    void test('call setup messages go only between members of one room, from the id their sender joined with', async () => {
      const [a, b, c, outsider] = await Promise.all(
        Array.from({ length: 4 }, connect)
      )
      await join(a.socket, 'calls-room', 'room-a')
      await join(b.socket, 'calls-room', 'room-b')
      await join(c.socket, 'calls-other', 'room-c')
      const atB = signalsOf(b.socket)
      const atC = signalsOf(c.socket)
      const offer = { type: 'offer', connectionId: 'mc_x', sdp: 'v=0' }
      const mark = {
        type: 'offer',
        connectionId: 'mc_mark',
        sdp: 'v=0 marker'
      }
      const from = server.output().length
      // Another room's member, a connection that never joined, a sender
      // id this connection did not join with, and an id nobody holds
      a.socket.emit('signal', 'room-a', 'room-c', offer)
      outsider.socket.emit('signal', 'room-a', 'room-b', offer)
      outsider.socket.emit('signal', 'outsider', 'room-b', offer)
      c.socket.emit('signal', 'room-a', 'room-b', offer)
      a.socket.emit('signal', 'room-a', 'nobody', offer)
      // Each socket's events arrive in order: once the marker is here, the
      // refused messages before it would already have been
      a.socket.emit('signal', 'room-a', 'room-b', mark)
      await eventually(() => Promise.resolve(atB.length), 1)
      assert.deepEqual(atB, [['room-a', mark]])
      assert.deepEqual(atC, [])
      await server.waitForOutput(
        'signal refused: not between room members',
        from
      )
      // The first refusal on each connection is logged: a's two, the
      // outsider's two and c's one sample down to one line each
      const refused = server
        .output()
        .slice(from)
        .split('\n')
        .filter((line) => line.includes('signal refused: not between'))
      assert.equal(refused.length, 3)
    })

    void test('a call setup message that is not well formed is refused and logged without its content', async () => {
      const [a, b] = await Promise.all(Array.from({ length: 2 }, connect))
      await join(a.socket, 'calls-bad', 'bad-a')
      await join(b.socket, 'calls-bad', 'bad-b')
      const atB = signalsOf(b.socket)
      const good = { type: 'offer', connectionId: 'mc_good', sdp: 'v=0' }
      const bad: unknown[][] = [
        [7, 'bad-b', good],
        ['bad-a', 7, good],
        ['bad-a', 'bad-b', null],
        ['bad-a', 'bad-b', 'offer'],
        ['bad-a', 'bad-b', { ...good, connectionId: 7 }],
        ['bad-a', 'bad-b', { ...good, connectionId: '' }],
        ['bad-a', 'bad-b', { ...good, connectionId: 'has space' }],
        ['bad-a', 'bad-b', { ...good, connectionId: 'x'.repeat(65) }],
        ['bad-a', 'bad-b', { ...good, type: 'hangup' }],
        ['bad-a', 'bad-b', { ...good, sdp: 7 }],
        ['bad-a', 'bad-b', { ...good, type: 'answer', sdp: undefined }],
        [
          'bad-a',
          'bad-b',
          { type: 'candidate', connectionId: 'mc_good', candidate: 'text' }
        ],
        [
          'bad-a',
          'bad-b',
          { type: 'candidate', connectionId: 'mc_good', candidate: null }
        ],
        ['bad-a', 'bad-b', { ...good, sdp: 'x'.repeat(64 * 1024) }]
      ]
      const from = server.output().length
      for (const args of bad) a.socket.emit('signal', ...args)
      a.socket.emit('signal', 'bad-a', 'bad-b', good)
      await eventually(() => Promise.resolve(atB.length), 1)
      assert.deepEqual(atB, [['bad-a', good]])
      const output = server.output().slice(from)
      // The first refusal is logged; the rest of this connection's flood
      // is sampled away
      assert.equal(output.split('signal needs a sender').length - 1, 1)
      assert.ok(!output.includes('has space'))
    })

    void test('refused call setup messages are logged on the first and then every hundredth', async () => {
      const a = await connect()
      await join(a.socket, 'flood-room', 'flood-a')
      for (let i = 0; i < 100; i++) {
        a.socket.emit('signal', 'flood-a', 'flood-b', null)
      }
      const count = () =>
        server.output().split('signal refused: not a call setup message')
          .length - 1
      await eventually(() => Promise.resolve(count()), 2)
      assert.equal(count(), 2)
    })

    void test('disconnecting removes every id the connection claimed', async () => {
      const [a, b, c] = await Promise.all(Array.from({ length: 3 }, connect))
      await join(a.socket, 'multi', 'peer-a')
      await join(b.socket, 'multi', 'peer-b')
      await join(c.socket, 'multi', 'peer-c1')
      await join(c.socket, 'multi', 'peer-c2')

      c.socket.disconnect()
      await eventually(() => Promise.resolve(a.events.disconnected.length), 2)
      assert.deepEqual([...a.events.disconnected].sort(), [
        'peer-c1',
        'peer-c2'
      ])
      assert.deepEqual([...b.events.disconnected].sort(), [
        'peer-c1',
        'peer-c2'
      ])
      assert.deepEqual(a.events.connected, ['peer-b', 'peer-c1', 'peer-c2'])
    })
  })
})

void describe('with a partial Twilio configuration', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))

  async function boot(env: Record<string, string>) {
    const child = spawn(process.execPath, ['src/index.ts'], {
      cwd: root,
      env: { ...process.env, PORT: String(await freePort()), ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    child.stdout
      .setEncoding('utf8')
      .on('data', (data: string) => (output += data))
    child.stderr
      .setEncoding('utf8')
      .on('data', (data: string) => (output += data))
    // 'close' fires after the stdio streams close, so output is complete
    const closed = once(child, 'close') as Promise<
      [number | null, NodeJS.Signals | null]
    >
    const spawnFailed = once(child, 'error').then(([error]) => {
      throw error
    })
    const controller = new AbortController()
    const deadline = sleep(10_000, undefined, {
      signal: controller.signal
    }).then(
      () => 'timed out' as const,
      () => 'aborted' as const
    )
    try {
      const result = await Promise.race([
        closed.then(([code]) => ({ code, output, timedOut: false })),
        spawnFailed,
        deadline.then((state) => {
          if (state === 'timed out') child.kill('SIGKILL')
          return { code: null, output, timedOut: state === 'timed out' }
        })
      ])
      if (result.timedOut) {
        await closed
        assert.fail(`server did not exit within 10s. Output:\n${output}`)
      }
      return result
    } finally {
      controller.abort()
      if (child.exitCode === null && !child.killed) child.kill('SIGKILL')
    }
  }

  void test('refuses to start with only TWILIO_ACCOUNT_SID set', async () => {
    const { code, output } = await boot({
      TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32),
      TWILIO_AUTH_TOKEN: ''
    })
    assert.equal(code, 1)
    assert.match(output, /TWILIO_AUTH_TOKEN is not set/)
    assert.doesNotMatch(output, /Pinto listening/)
  })

  void test('refuses to start with only TWILIO_AUTH_TOKEN set', async () => {
    const { code, output } = await boot({
      TWILIO_ACCOUNT_SID: '',
      TWILIO_AUTH_TOKEN: 'secret'
    })
    assert.equal(code, 1)
    assert.match(output, /TWILIO_ACCOUNT_SID is not set/)
    assert.doesNotMatch(output, /Pinto listening/)
  })
})

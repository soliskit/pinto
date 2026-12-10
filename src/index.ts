import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { Server as SocketServer, type Socket } from 'socket.io'
import { getIceServers, missingTwilioSetting } from './ice-servers.ts'
import { escapeLogId } from './escape-log-id.ts'

function resolvePort(): number {
  const configured = process.env.PORT
  if (configured === undefined || configured === '') {
    console.log('Pinto: PORT is not set, using the default port 443.')
    return 443
  }
  const port = Number(configured)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(
      `Pinto cannot start: PORT=${configured} is not a port number. ` +
        `Set PORT to a whole number from 1 to 65535, for example PORT=3000.`
    )
    process.exit(1)
  }
  return port
}

const PORT = resolvePort()
const publicDir = fileURLToPath(new URL('../public/', import.meta.url))

// Browsers that do not resolve 'self' to WebSocket schemes also get a socket
// address derived only from authorized configuration: Render's own hostname
// variable on the deployment (its external address is HTTPS), or the
// server's own port locally (plain HTTP). The derived entry matches the
// current deployment's origin; served under another name, the variable does
// not follow it. Anything malformed is dropped: a bad value must never reach
// the header.
const HOSTNAME_SHAPE =
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/
function socketSources(): string[] {
  const deployed = process.env.RENDER_EXTERNAL_HOSTNAME
  if (deployed !== undefined) {
    return HOSTNAME_SHAPE.test(deployed) ? [`wss://${deployed}`] : []
  }
  return [`ws://localhost:${String(PORT)}`, `ws://127.0.0.1:${String(PORT)}`]
}

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob:",
  ["connect-src 'self'", ...socketSources()].join(' '),
  "media-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join('; ')

const PAGE_HEADERS = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY'
}

const app = express()
// The framework's X-Powered-By header names the stack on Express-handled
// responses; application HTTP responses must not carry it.
app.disable('x-powered-by')
const server = http.createServer(app)
const io = new SocketServer(server)

app.use((req, res, next) => {
  // Dot-only room names are invalid under the room-link rule; refuse them
  // before path normalization, static file handling or the room route can
  // redirect or serve anything for them
  let pathname: string
  try {
    pathname = decodeURIComponent(req.originalUrl.split('?')[0])
  } catch {
    res.status(400).send('The address has a malformed percent escape.')
    return
  }
  const match = /^\/room\/(\.+)\/?$/.exec(pathname)
  if (match) {
    res.status(404).send(`"${match[1]}" is not a valid room name.`)
    return
  }
  // The room page takes its room name from the /room/<name> address, so its
  // file name has no room to join; send it to the home page instead
  if (path.posix.normalize(pathname).toLowerCase() === '/room.html') {
    res.redirect('/')
    return
  }
  // Any other name outside the room-name rule is refused here as well, so
  // the page never opens and asks for the microphone before a refusal. The
  // name is read the way the page reads it: one final literal slash is link
  // formatting, an encoded slash stays in the name
  const roomAddress = /^\/room\/(.*)$/i.exec(req.originalUrl.split('?')[0])
  if (
    roomAddress &&
    !ROOM_NAME_RULE.test(
      decodeURIComponent(roomAddress[1].replace(/\/$/, '')).trim().toLowerCase()
    )
  ) {
    res.status(404).type('text').send(ROOM_NAME_REASON)
    return
  }
  next()
})
// Every page the static handler serves, however its address is written,
// carries the page policy. Other static assets stay outside it.
app.use(
  express.static(publicDir, {
    setHeaders(res, filePath) {
      if (filePath.toLowerCase().endsWith('.html')) res.set(PAGE_HEADERS)
    }
  })
)
app.get('/room/:roomId', (_req, res) => {
  res.set(PAGE_HEADERS)
  res.sendFile('room.html', { root: publicDir })
})
app.get('/config', async (_req, res) => {
  res.json({
    iceServers: await getIceServers(),
    // Shortened timings for the test suite, served only when it asks.
    ...(process.env.PINTO_TEST_TIMINGS
      ? {
          timings: {
            joinRetryMs: 200,
            requestTimeoutMs: 500,
            transportRetryDelayMs: 50,
            transportRetryDelayMaxMs: 100,
            pendingCallTimeoutMs: 2_000
          }
        }
      : {})
  })
})

// Who is in each room: roomId -> (userId -> socket id that joined with it)
// The adapter keeps channels of its own in the same flat namespace, so the
// app's room traffic is namespaced away from them.
const appRoom = (name: string) => `room:${name}`
const rooms = new Map<string, Map<string, string>>()
// Each join of an id into a room gets the next epoch for that pair, so a
// page can tell a member's new session from the session its kept call
// belongs to; epochs die with their room
const roomEpochs = new Map<string, Map<string, number>>()

// The room-name rule: names are trimmed and lowercased, then letters,
// numbers, spaces and dashes, up to 40 characters; anything else is
// refused with a shown reason. The home page applies the same trim and
// lowercase before navigating; enforcing the rule here holds raw
// Socket.IO clients to it too.
const ROOM_NAME_RULE = /^[a-z0-9 -]{1,40}$/
const ROOM_NAME_REASON =
  'Room names can use letters (A-Z), numbers, spaces and dashes, up to 40 characters.'

// One connection may hold at most this many ids across all rooms. A page
// joins with one id, so the cap leaves room for reconnects and groups while
// bounding the work each relayed message and disconnect scans through.
const JOINS_PER_CONNECTION_MAX = 16
const JOIN_LIMIT_REASON =
  'This connection has joined too many rooms or ids. Reload the page to start again.'

// One room holds at most this many members. The page renders one call
// panel per member, so past a small crowd the panels and their media
// connections are the limit; the cap keeps a room usable instead of
// letting it grow until every member's call degrades.
const MEMBERS_PER_ROOM_MAX = 20
const ROOM_FULL_REASON = 'This room is full. Try again when someone has left.'

// Call setup messages the server passes between two members of one room.
// It checks who is sending and where it goes, and keeps only the fields it
// knows; the browsers check what the description or candidate says.
const SIGNAL_MAX_CHARS = 64 * 1024
const CONNECTION_ID_RULE = /^[A-Za-z0-9_-]{1,64}$/
const CONNECTION_ID_REASON =
  'That id cannot join. Reload the page to start with a fresh one.'

type Signal =
  | { type: 'offer' | 'answer'; connectionId: string; sdp: string }
  | { type: 'candidate'; connectionId: string; candidate: object }

function readSignal(message: unknown): Signal | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const { type, connectionId, sdp, candidate } = message as Record<
    string,
    unknown
  >
  if (
    typeof connectionId !== 'string' ||
    !CONNECTION_ID_RULE.test(connectionId)
  )
    return undefined
  let signal: Signal
  if (type === 'offer' || type === 'answer') {
    if (typeof sdp !== 'string') return undefined
    signal = { type, connectionId, sdp }
  } else if (type === 'candidate') {
    if (typeof candidate !== 'object' || candidate === null) return undefined
    signal = { type, connectionId, candidate }
  } else {
    return undefined
  }
  return JSON.stringify(signal).length > SIGNAL_MAX_CHARS ? undefined : signal
}

io.on('connection', (socket: Socket) => {
  console.log(`${socket.id} - connected`)

  // How many ids this connection holds; they are released only when it
  // disconnects, so a count is exact
  let joinedIds = 0

  // Refused call setup messages are logged the first time and then every
  // hundredth time on this connection: a genuine mistake still shows up in
  // the log, while a client flooding bad messages cannot flood the log
  let refusedSignals = 0
  const logRefusal = (line: string) => {
    refusedSignals++
    if (refusedSignals === 1 || refusedSignals % 100 === 0) {
      console.error(`${socket.id} - ${line}`)
    }
  }

  socket.on('join-room', (roomId: unknown, userId: unknown, reply: unknown) => {
    const answer =
      typeof reply === 'function'
        ? (reply as (value: unknown) => void)
        : undefined
    // Malformed requests (a non-string name or a missing id) get no answer;
    // a well-formed name outside the rule is refused with its reason below.
    if (typeof roomId !== 'string' || typeof userId !== 'string' || !userId) {
      console.error(`${socket.id} - join-room needs a roomId and userId`)
      return
    }
    if (!CONNECTION_ID_RULE.test(userId)) {
      // The rule matches the one signal relaying already holds ids to, so
      // a joinable id can always be relayed, and a huge or control-carrying
      // id never reaches a room, a broadcast or a log line
      console.error(`${socket.id} - join-room refused: id outside the rule`)
      answer?.(CONNECTION_ID_REASON)
      return
    }
    const room = roomId.trim().toLowerCase()
    if (!ROOM_NAME_RULE.test(room)) {
      // The refusal carries the reason so a client can show it. The same
      // name can never join, but the answered refusal keeps the
      // acknowledgement contract the duplicate-id refusal uses.
      console.error(`${socket.id} - join-room refused: name outside the rule`)
      answer?.(ROOM_NAME_REASON)
      return
    }
    let members = rooms.get(room)
    const owner = members?.get(userId)
    if (owner && owner !== socket.id) {
      // The id is in the room under another connection: joining with it
      // would let one person speak or leave as another. The refusal is
      // answered so a page can try again once the other connection is
      // really gone.
      console.error(`${socket.id} - join-room refused: id already in room`)
      answer?.(null)
      return
    }
    const firstJoin = !members?.has(userId)
    if (firstJoin && (members?.size ?? 0) >= MEMBERS_PER_ROOM_MAX) {
      // A full room refuses newcomers but always lets a member rejoin:
      // its id already has a seat, so firstJoin is false for it
      console.error(`${socket.id} - join-room refused: room is full`)
      answer?.(ROOM_FULL_REASON)
      return
    }
    if (firstJoin && joinedIds >= JOINS_PER_CONNECTION_MAX) {
      // The refusal carries the reason so a client can show it, like the
      // room-name refusal, and no room entry is created for it
      console.error(`${socket.id} - join-room refused: too many ids`)
      answer?.(JOIN_LIMIT_REASON)
      return
    }
    if (!members) {
      members = new Map()
      rooms.set(room, members)
    }
    let epochs = roomEpochs.get(room)
    if (!epochs) {
      epochs = new Map()
      roomEpochs.set(room, epochs)
    }
    let epoch = epochs.get(userId) ?? 0
    if (firstJoin) {
      epoch += 1
      epochs.set(userId, epoch)
      joinedIds++
      console.log(
        `${socket.id} - user: ${escapeLogId(userId)} - joined: ${room}`
      )
      members.set(userId, socket.id)
      void socket.join(appRoom(room))
    }
    // Every valid join, first or repeat, learns who is in the room and at
    // which epoch, so every member id a page calls or answers comes from
    // the server and a rejoined member is known to be a new session
    answer?.(
      [...members.keys()]
        .filter((id) => id !== userId)
        .map((id) => [id, epochs.get(id)])
    )
    if (firstJoin) {
      socket.to(appRoom(room)).emit('user-connected', userId, epoch)
    }
  })

  // A member sends a call setup message to another member of the same room.
  // The sender id must be one this connection joined with, and the receiver
  // must be in that room too; anything else is dropped without an answer, so
  // nobody learns who is or is not in a room they have not joined.
  socket.on('signal', (from: unknown, to: unknown, message: unknown) => {
    if (typeof from !== 'string' || typeof to !== 'string') {
      logRefusal('signal needs a sender and a receiver')
      return
    }
    const signal = readSignal(message)
    if (!signal) {
      logRefusal('signal refused: not a call setup message')
      return
    }
    for (const members of rooms.values()) {
      if (members.get(from) !== socket.id) continue
      const receiver = members.get(to)
      if (receiver === undefined) continue
      io.to(receiver).emit('signal', from, signal)
      return
    }
    logRefusal('signal refused: not between room members')
  })

  socket.on('disconnect', (reason) => {
    for (const [roomId, members] of rooms) {
      for (const [userId, socketId] of members) {
        if (socketId === socket.id) {
          console.log(
            `${socket.id} - user: ${escapeLogId(userId)} - left: ${roomId} (${reason})`
          )
          members.delete(userId)
          socket.to(appRoom(roomId)).emit('user-disconnected', userId, reason)
        }
      }
      if (members.size === 0) {
        rooms.delete(roomId)
        roomEpochs.delete(roomId)
      }
    }
  })
})

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EACCES') {
    console.error(
      `Pinto cannot listen on port ${String(PORT)}: permission denied. ` +
        `Set PORT to a port the server is permitted to use, for example PORT=3000.`
    )
    process.exit(1)
  }
  if (error.code === 'EADDRINUSE') {
    console.error(
      `Pinto cannot listen on port ${String(PORT)}: the port is already in use. ` +
        `Set PORT to a free port.`
    )
    process.exit(1)
  }
  throw error
})

const missingTwilio = missingTwilioSetting()
if (missingTwilio) {
  console.error(
    `Pinto cannot start: ${missingTwilio} is not set. ` +
      `Set both TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN, or unset both ` +
      `to use the public STUN server.`
  )
  process.exit(1)
}

server.listen(PORT, () => {
  console.log(`Pinto listening on http://localhost:${String(PORT)}`)
})
